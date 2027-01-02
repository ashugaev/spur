"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useRequestAnswers } from "@/hooks/useRequestAnswers";
import { canOpenRequest, requestAnswers } from "@/lib/request-answers";
import { AttentionZone } from "@/components/AttentionZone";
import { AuthAlertsBanner } from "@/components/AuthAlertsBanner";
import type { SessionRowAction } from "@/components/SessionRow";
import { useSessionActionDialogs } from "@/components/SessionActionDialogs";
import { BusyContent } from "@/components/BusyContent";
import { CenteredLoader } from "@/components/CenteredLoader";
import { BrandGlyph } from "@/components/BrandGlyph";
import { DataRow, RowIconButton } from "@/components/DataRow";
import { Zone } from "@/components/Zone";
import { StatusBar } from "@/components/StatusBar";
import { ShortcutHints } from "@/components/ShortcutHints";
import { EmptyState } from "@/components/EmptyState";
import { IconCloseButton } from "@/components/IconCloseButton";
import { ChatIcon } from "@/components/icons/ChatIcon";
import { CloseIcon } from "@/components/icons/CloseIcon";
import { IconSliders } from "@/components/icons/IconSliders";
import { FiltersModal } from "@/components/FiltersModal";
import { NeedsInputDialog } from "@/components/NeedsInputDialog";
import { GithubRateLimitDialog } from "@/components/GithubRateLimitDialog";
import { QUOTA_OVERRIDE_VERBS, QuotaOverrideDialog } from "@/components/QuotaOverrideDialog";
import { OpenPrActionDialog } from "@/components/OpenPrActionDialog";
import { SpawnModal, type SpawnModalProps } from "@/components/SpawnModal";
import { TerminalModal } from "@/components/TerminalModal";
import { ToastViewport } from "@/components/Toast";
import { VoiceControls, VoiceStatusHint, voicePlaceholder } from "@/components/VoiceInput";
import { FOCUS_RING_CLASS, INPUT_CLASS, SECONDARY_BUTTON_CLASS } from "@/design/classes";
import { toneColor } from "@/design/tone";
import { useFooterPopover } from "@/lib/footer-popover";
import { useInputHistory } from "@/hooks/useInputHistory";
import { MOBILE_BREAKPOINT, useMediaQuery } from "@/hooks/useMediaQuery";
import {
  buildSpawnOverrides,
  buildSpawnSessionPayload,
  HOST_AUTH_CHOICE,
  type SpawnAuthChoice,
} from "@/lib/spawn-payload";
import { initialReasoningIntent, type ReasoningIntent } from "@/lib/reasoning-effort";
import { useToasts } from "@/hooks/useToasts";
import { useSpawnAttachments } from "@/hooks/useSpawnAttachments";
import { useVoiceInput } from "@/hooks/useVoiceInput";
import { errorMessage, readResponsePayload, responseErrorMessage } from "@/lib/json-payload";
import { JiraIcon, isReviewLinkLabel, usePrReadyUrls } from "@/lib/link-icons";
import { matchesSessionSearch } from "@/lib/session-search";
import {
  findLastUsedModel,
  mergeDashboardRows,
  PROJECTS_QUERY_KEY,
  readDashboardResource,
  readDashboardSession,
  readDashboardSessions,
  readLastUsedModel,
} from "@/lib/dashboard-sessions";
import { nextPollDelayMs } from "@/lib/poller";
import {
  buildSessionPath,
  getTerminalQuerySessionId,
  withTerminalQuery,
} from "@/lib/project-routes";
import { normalizeBranchName } from "@/lib/branch-name";
import {
  clearSpawnDraft,
  readSpawnDraft,
  writeSpawnDraft,
  type SpawnDraft,
} from "@/lib/spawn-draft";
import { readSpawnBatchConflict } from "@/lib/spawn-batch-conflict";
import { useResolvedSpawnDefaults } from "@/lib/spawn-defaults";
import { isBacklogItemActivelyWorked, isBacklogOwnerState } from "@/lib/backlog-match";
import { reconcileSessionMode, sessionModeOptions } from "@/lib/session-modes";
import { AGENT_OPTIONS, type AgentName } from "@/lib/agents";
import { isVoiceToggleHotkey } from "@/lib/submit-hotkeys";
import {
  killConfirmText,
  SessionLifecycleConsumer,
  type LifecycleIntent,
} from "@/lib/session-lifecycle";
import {
  ATTENTION_LANE_META,
  ATTENTION_ZONE_ORDER,
  collapseDeskRows,
  isGithubPrCheckUnavailablePayload,
  isOpenPrActionRequiredPayload,
  isSessionNotRestorablePayload,
  isTerminalSession,
  toDashboardSession,
  type AttentionLevel,
  type AvailableBacklogItem,
  type BranchExistsResponse,
  type CreateProjectRequest,
  type CreateProjectResponse,
  type DashboardSession,
  type DeskCollapsedRow,
  type GithubPrCheckUnavailablePayload,
  type OpenPrAction,
  type OpenPrActionRequiredPayload,
  type ProjectInfo,
  type SessionTransition,
  type SpurSessionView,
  type SpurPreflightTokenUsageView,
  type SpurSessionsResponse,
  type UpdateProjectRequest,
  type UpdateProjectResponse,
  type WorkspaceMode,
  type QuotaBlockedPayload,
  isQuotaBlockedPayload,
} from "@/lib/types";
import { TagsContext, useSessionTags, type TagsContextValue } from "@/components/TagsContext";
import { useBackendConnection } from "@/lib/backend-connection-context";
import { useVersionSwitch } from "@/lib/version-switch-context";
import { tagCatalogQueryKey, useTagCatalog } from "@/hooks/useTagCatalog";
import { CronJobsModal } from "@/components/CronJobsModal";

const SESSIONS_POLL_INTERVAL_MS = 5_000;
const CLOSED_SESSIONS_QUERY_KEY = ["sessions", "closed"] as const;
const BACKLOG_QUERY_KEY = ["dashboard-backlog"] as const;
const LANE_ORDER_SET: ReadonlySet<string> = new Set(ATTENTION_ZONE_ORDER);
const DEFAULT_COLLAPSED_MOBILE_CATEGORIES: AttentionLevel[] = ["stopped"];
const LAST_SPAWN_PROJECT_STORAGE_KEY = "spur:last-spawn-project";
const TAG_FILTERS_STORAGE_KEY = "spur:tag-filters";
const LEGACY_TAG_FILTER_STORAGE_KEY = "spur:tag-filter";
const DASHBOARD_SEARCH_TOOL_BUTTON_CLASS =
  "inline-flex h-7 w-7 shrink-0 items-center justify-center bg-transparent text-[var(--color-text-primary)] transition hover:bg-[var(--color-hover-overlay)]";
const COLLAPSED_CATEGORIES_STORAGE_KEY = "spur:mobile-collapsed-categories";
const BACKLOG_EXPANDED_STORAGE_KEY = "spur:backlog-expanded";
const SPAWN_PROMPT_HISTORY_STORAGE_KEY = "spur:input-history:spawn-prompt";
const SPAWN_DRAFT_SAVE_DELAY_MS = 500;
const SHEPHERD_PROJECT_ID = "spur-shepherd";

type DashboardSessionsSnapshot = SpurSessionsResponse & {
  completeHistory?: true;
  activeReadSequence?: number;
};

function readCollapsedCategories(): Set<AttentionLevel> {
  if (typeof window === "undefined") return new Set();
  const raw = window.localStorage.getItem(COLLAPSED_CATEGORIES_STORAGE_KEY);
  if (!raw) return new Set(DEFAULT_COLLAPSED_MOBILE_CATEGORIES);
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((v): v is AttentionLevel => LANE_ORDER_SET.has(v as string)));
  } catch {
    return new Set();
  }
}

function buildSessionProjectLabelMap(
  projects: readonly ProjectInfo[],
  sessions: readonly SpurSessionView[],
): Map<string, string> {
  const labels = new Map(projects.map((project) => [project.id, project.name]));
  for (const session of sessions) {
    if (!labels.has(session.project)) {
      labels.set(session.project, session.project);
    }
  }
  return labels;
}

function sessionReviewUrl(session: DashboardSession): string | undefined {
  return session.links.find((link) => isReviewLinkLabel(link.label))?.url;
}

interface FacetFilterState {
  projectId: string;
  tagFilters: readonly string[];
  agentFilter: readonly AgentName[];
  searchQuery: string;
  prReadyOnly: boolean;
  prReady: { readonly ready: ReadonlySet<string>; readonly loaded: boolean };
}

type FacetDimension = "project" | "tag" | "agent" | "prReady";

// Whether `session` passes every facet filter dimension EXCEPT `exclude` —
// the shared predicate behind every Filters modal chip count, so a chip
// never counts against its own selection.
function sessionMatchesFacetFilters(
  session: DashboardSession,
  exclude: FacetDimension,
  filters: FacetFilterState,
): boolean {
  if (exclude !== "project" && filters.projectId && session.projectId !== filters.projectId) {
    return false;
  }
  if (
    exclude !== "tag" &&
    filters.tagFilters.length > 0 &&
    !filters.tagFilters.some((tag) => session.tags.includes(tag))
  ) {
    return false;
  }
  if (
    exclude !== "agent" &&
    filters.agentFilter.length > 0 &&
    !filters.agentFilter.includes(session.agent)
  ) {
    return false;
  }
  if (filters.searchQuery && !matchesSessionSearch(session, filters.searchQuery)) {
    return false;
  }
  if (exclude !== "prReady" && filters.prReadyOnly && filters.prReady.loaded) {
    const url = sessionReviewUrl(session);
    if (!url || !filters.prReady.ready.has(url)) return false;
  }
  return true;
}

// Tallies desks (not sessions) per facet key: a desk counts once for a key
// as soon as ANY member session carries it — the same "any member of the
// desk" rule `tagFilteredSessions` / `agentFilteredSessions` /
// `prReadyFilteredSessions` use to actually narrow the list, so a desk whose
// matching session (e.g. a ready PR link) lives on a subagent rather than
// the anchor still counts here. Drives every Filters modal chip count
// (project, agent, tag, PR-ready) through one path instead of four
// hand-rolled copies, each of which must independently remember to skip
// only its own dimension.
function buildFacetCounts<T extends string>(
  sessions: readonly DashboardSession[],
  exclude: FacetDimension,
  filters: FacetFilterState,
  keyFn: (session: DashboardSession) => readonly T[],
): Map<T, number> {
  const deskKeysByValue = new Map<T, Set<string>>();
  for (const session of sessions) {
    if (!sessionMatchesFacetFilters(session, exclude, filters)) continue;
    for (const key of keyFn(session)) {
      let deskKeys = deskKeysByValue.get(key);
      if (!deskKeys) {
        deskKeys = new Set();
        deskKeysByValue.set(key, deskKeys);
      }
      deskKeys.add(session.deskKey);
    }
  }
  const counts = new Map<T, number>();
  for (const [key, deskKeys] of deskKeysByValue) counts.set(key, deskKeys.size);
  return counts;
}

// Desks matching every active filter except `exclude` — the "All" chip count
// for that dimension. Not the sum of that section's per-option counts: a desk
// carrying two tags counts once here but once per tag in `buildFacetCounts`,
// and untagged desks count here but appear in no per-tag bucket.
function countFacetDesks(
  sessions: readonly DashboardSession[],
  exclude: FacetDimension,
  filters: FacetFilterState,
): number {
  const deskKeys = new Set<string>();
  for (const session of sessions) {
    if (sessionMatchesFacetFilters(session, exclude, filters)) deskKeys.add(session.deskKey);
  }
  return deskKeys.size;
}

function sameDeskActiveSessions(
  sessions: readonly DashboardSession[],
  session: DashboardSession,
): DashboardSession[] {
  return sessions.filter(
    (candidate) =>
      candidate.deskKey === session.deskKey &&
      candidate.status !== "killed" &&
      candidate.status !== "completed",
  );
}

async function allocatePreflightBatch(project: string): Promise<string> {
  const allocation = await fetch(`/api/projects/${encodeURIComponent(project)}/preflight-batches`, {
    method: "POST",
  });
  const result: unknown = await allocation.json();
  if (
    !allocation.ok ||
    typeof result !== "object" ||
    result === null ||
    !("preflightBatchId" in result) ||
    typeof result.preflightBatchId !== "string" ||
    !result.preflightBatchId
  ) {
    throw new Error("Failed to allocate pre-flight usage batch");
  }
  return result.preflightBatchId;
}

function BacklogZone({
  items,
  projectNameMap,
  canTake,
  onTake,
  collapsed,
  onToggle,
}: {
  items: readonly AvailableBacklogItem[];
  projectNameMap: Map<string, string>;
  canTake: boolean;
  onTake: (item: AvailableBacklogItem) => void;
  collapsed: boolean;
  onToggle: () => void;
}) {
  if (items.length === 0) return null;
  return (
    <Zone
      label="Backlog"
      tone="attention"
      count={items.length}
      collapsed={collapsed}
      onToggle={onToggle}
    >
      {items.map((item) => {
        const itemKey = `${item.projectId}:${item.backlogId}:${item.externalId}`;
        return (
          <DataRow key={itemKey}>
            <a
              className="flex min-w-0 flex-1 items-center gap-2 truncate text-[var(--color-text-secondary)] transition hover:text-[var(--color-text-primary)] hover:no-underline"
              href={item.url}
              rel="noreferrer"
              target="_blank"
            >
              <span
                aria-label={BACKLOG_PROVIDER_LABELS[item.provider]}
                className="flex shrink-0 items-center text-[var(--color-text-tertiary)]"
                role="img"
                title={BACKLOG_PROVIDER_LABELS[item.provider]}
              >
                {BACKLOG_PROVIDER_ICONS[item.provider]}
              </span>
              <span className="shrink-0 font-bold uppercase text-[var(--color-text-primary)]">
                {item.key}
              </span>
              <span className="min-w-0 truncate">{item.title}</span>
            </a>
            <span className="hidden w-[7rem] shrink-0 truncate text-right text-label uppercase tracking-label text-[var(--color-text-tertiary)] sm:inline">
              {projectNameMap.get(item.projectId) ?? item.projectId}
            </span>
            <RowIconButton
              activeClass="border-[var(--color-border-default)] text-[var(--color-text-secondary)] hover:border-[var(--color-accent)] hover:text-[var(--color-accent)]"
              disabled={!canTake}
              label="Take task"
              onClick={() => onTake(item)}
            >
              <IconTake />
            </RowIconButton>
          </DataRow>
        );
      })}
    </Zone>
  );
}

function IconAlert() {
  return (
    <svg
      className="h-4 w-4"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
    </svg>
  );
}
function IconClock() {
  return (
    <svg
      className="h-4 w-4"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
    >
      <circle cx="12" cy="12" r="10" />
      <path d="M12 6v6l4 2" />
    </svg>
  );
}
function IconGauge() {
  return (
    <svg
      className="h-4 w-4"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="m12 14 4-4" />
      <path d="M3.34 19a10 10 0 1 1 17.32 0" />
    </svg>
  );
}
function IconBolt() {
  return (
    <svg
      className="h-4 w-4"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
    >
      <path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" />
    </svg>
  );
}
function IconCheck() {
  return (
    <svg
      className="h-4 w-4"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}
function IconStop() {
  return (
    <svg
      className="h-4 w-4"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="5" y="5" width="14" height="14" />
    </svg>
  );
}

function IconPlus({ className }: { className: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
    >
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

// Icon per lane for the Filters modal Status section. Label/color live in
// the single shared `ATTENTION_LANE_META` (also used by AttentionZone), so
// only the icon assignment — which AttentionZone doesn't render — stays here.
const STATUS_LANE_ICONS: Record<AttentionLevel, ReactNode> = {
  error: <IconAlert />,
  rate_limited: <IconGauge />,
  respond: <ChatIcon />,
  working: <IconBolt />,
  pending: <IconClock />,
  completed: <IconCheck />,
  stopped: <IconStop />,
  done: <IconCheck />,
};

function IconEdit() {
  return (
    <svg
      className="h-4 w-4"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
  );
}

function IconShepherd() {
  return (
    <svg
      className="h-4 w-4"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="6" y="8" width="12" height="10" />
      <path d="M9 8V5" />
      <path d="M15 8V5" />
      <circle cx="10" cy="13" r="1" fill="currentColor" stroke="none" />
      <circle cx="14" cy="13" r="1" fill="currentColor" stroke="none" />
      <path d="M10 16h4" />
      <path d="M4 12h2" />
      <path d="M18 12h2" />
    </svg>
  );
}

function IconTrash() {
  return (
    <svg
      className="h-4 w-4"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polyline points="3 6 5 6 21 6" />
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
      <path d="M10 11v6" />
      <path d="M14 11v6" />
      <path d="M9 6V4a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2" />
    </svg>
  );
}

function IconTake() {
  return (
    <svg
      className="h-3.5 w-3.5"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </svg>
  );
}

const BACKLOG_PROVIDER_ICONS: Record<AvailableBacklogItem["provider"], React.ReactNode> = {
  jira: <JiraIcon />,
};

const BACKLOG_PROVIDER_LABELS: Record<AvailableBacklogItem["provider"], string> = {
  jira: "Jira",
};

function readLocationSearch(): string {
  if (typeof window === "undefined") return "";
  return window.location.search;
}

function projectOptionLabel(project: ProjectInfo): string {
  return project.kind === "shepherd" ? `${project.name} (Built In)` : project.name;
}

function sortProjects(left: ProjectInfo, right: ProjectInfo): number {
  if (left.kind === "shepherd") return -1;
  if (right.kind === "shepherd") return 1;
  return left.name.localeCompare(right.name, undefined, { sensitivity: "base" });
}

function ProjectMenu({
  activeProjectName,
  projects,
  selectedProjectId,
  onSelectProject,
  onNewProject,
  onEdit,
}: {
  activeProjectName: string;
  projects: ProjectInfo[];
  selectedProjectId: string;
  onSelectProject: (projectId: string) => void;
  onNewProject: () => void;
  onEdit: (project: ProjectInfo) => void;
}) {
  const popover = useFooterPopover();
  return (
    <div
      ref={popover.containerRef}
      className="relative"
      onBlur={popover.onBlur}
      onMouseEnter={popover.onMouseEnter}
      onMouseLeave={popover.onMouseLeave}
    >
      <button
        aria-expanded={popover.open}
        aria-haspopup="menu"
        aria-label={`Project filter: ${activeProjectName}`}
        className="inline-flex min-w-0 max-w-full items-center text-[var(--color-text-primary)] transition hover:text-[var(--color-accent)]"
        type="button"
        onClick={popover.toggle}
      >
        <span className="inline-flex min-w-0 max-w-[124px] items-center gap-1 text-body font-bold uppercase tracking-display md:max-w-[230px] md:text-title">
          <span className="block min-w-0 truncate">{activeProjectName}</span>
          <svg
            aria-hidden="true"
            data-testid="project-filter-chevron"
            className="pointer-events-none mt-px h-4 w-4 shrink-0"
            fill="currentColor"
            viewBox="0 0 16 16"
          >
            <path d="M4 6.5 8 10.5 12 6.5Z" />
          </svg>
        </span>
      </button>
      {popover.open ? (
        <div
          className="absolute left-0 top-full z-50 mt-1 flex max-h-[calc(100dvh-4rem)] min-w-[260px] max-w-[calc(100vw-1rem)] flex-col border border-[var(--color-border-default)] bg-[var(--color-bg-elevated)] p-2 shadow-raised"
          role="menu"
        >
          <div className="mb-1 transition hover:bg-[var(--color-hover-overlay)]">
            <button
              aria-checked={selectedProjectId === ""}
              className={`flex w-full items-center gap-2 border px-2 py-1.5 text-left font-bold uppercase transition hover:border-[var(--color-accent)] hover:text-[var(--color-accent)] ${selectedProjectId === "" ? "border-[var(--color-accent)] bg-[var(--color-accent)]/10 text-[var(--color-accent)]" : "border-transparent text-[var(--color-text-primary)]"}`}
              onClick={() => {
                popover.dismiss();
                onSelectProject("");
              }}
              role="menuitemradio"
              type="button"
            >
              <span aria-hidden="true" className="w-3 text-center">
                {selectedProjectId === "" ? "✓" : ""}
              </span>
              <span>All Projects</span>
            </button>
          </div>
          {projects.length === 0 ? (
            <p className="px-2 py-1.5 text-[var(--color-text-tertiary)]">No projects yet.</p>
          ) : (
            <ul className="flex min-h-0 flex-col overflow-y-auto" role="group">
              {projects.map((project) => (
                <li
                  key={project.id}
                  role="none"
                  className="group flex items-center gap-2 border-t border-[var(--color-border-subtle)] py-1.5 transition hover:bg-[var(--color-hover-overlay)]"
                >
                  {project.configured ? (
                    <button
                      aria-checked={selectedProjectId === project.id}
                      className={`flex min-w-0 flex-1 items-center gap-2 border px-2 py-1.5 text-left transition hover:border-[var(--color-accent)] hover:text-[var(--color-accent)] ${selectedProjectId === project.id ? "border-[var(--color-accent)] bg-[var(--color-accent)]/10 text-[var(--color-accent)]" : "border-transparent text-[var(--color-text-primary)]"}`}
                      onClick={() => {
                        popover.dismiss();
                        onSelectProject(project.id);
                      }}
                      role="menuitemradio"
                      type="button"
                    >
                      <span aria-hidden="true" className="w-3 shrink-0 text-center">
                        {selectedProjectId === project.id ? "✓" : ""}
                      </span>
                      <span className="min-w-0 truncate">{project.name}</span>
                      {project.kind === "shepherd" ? (
                        <span className="shrink-0 border border-[var(--color-border-default)] px-1.5 py-0.5 text-label uppercase text-[var(--color-text-tertiary)]">
                          built-in
                        </span>
                      ) : null}
                    </button>
                  ) : (
                    <span className="min-w-0 flex-1 truncate text-[var(--color-text-primary)]">
                      {project.name}
                    </span>
                  )}
                  {project.kind === "shepherd" && !project.configured ? (
                    <span className="border border-[var(--color-border-default)] px-1.5 py-0.5 text-label uppercase text-[var(--color-text-tertiary)]">
                      built-in
                    </span>
                  ) : null}
                  {!project.configured ? (
                    <span className="border border-[var(--color-border-default)] px-1.5 py-0.5 text-label uppercase text-[var(--color-text-tertiary)]">
                      unconfigured
                    </span>
                  ) : null}
                  <button
                    aria-label={`Edit ${project.name}`}
                    className="border border-transparent px-1.5 py-1 text-[var(--color-text-tertiary)] transition group-hover:border-[var(--color-border-subtle)] hover:border-[var(--color-border-strong)] hover:text-[var(--color-accent)]"
                    onClick={() => {
                      popover.dismiss();
                      onEdit(project);
                    }}
                    role="menuitem"
                    type="button"
                  >
                    <IconEdit />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <a
            href={
              selectedProjectId
                ? `/pages?project=${encodeURIComponent(selectedProjectId)}`
                : "/pages"
            }
            role="menuitem"
            onClick={popover.dismiss}
            className="mt-2 flex items-center gap-2 border-t border-[var(--color-border-subtle)] px-2 py-1.5 font-bold uppercase text-[var(--color-text-primary)] transition hover:text-[var(--color-accent)]"
          >
            <svg
              aria-hidden="true"
              className="h-4 w-4"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
            >
              <path d="M6 3h8l4 4v14H6zM14 3v5h4M9 12h6M9 16h6" />
            </svg>
            Pages
          </a>
          <Link
            href={
              selectedProjectId
                ? `/agents?project=${encodeURIComponent(selectedProjectId)}`
                : "/agents"
            }
            role="menuitem"
            onClick={popover.dismiss}
            className={`flex items-center gap-2 px-2 py-1.5 font-bold uppercase text-[var(--color-text-primary)]! transition hover:text-[var(--color-accent)]! hover:no-underline! ${FOCUS_RING_CLASS}`}
          >
            <svg
              aria-hidden="true"
              className="h-4 w-4"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
            >
              <path d="M4 4h16v16H4zM8 8h8M8 12h8M8 16h5" />
            </svg>
            Agent definitions
          </Link>
          <button
            className="mt-2 w-full bg-[var(--color-accent)] px-2 py-1.5 text-left font-bold uppercase text-[var(--color-text-inverse)] transition hover:bg-[var(--color-accent-hover)]"
            onClick={() => {
              popover.dismiss();
              onNewProject();
            }}
            role="menuitem"
            type="button"
          >
            + New project
          </button>
        </div>
      ) : null}
    </div>
  );
}

function NewProjectModal({
  displayName,
  prefix,
  path,
  error,
  missingPath,
  submitting,
  onDisplayNameChange,
  onPrefixChange,
  onPathChange,
  onSubmit,
  onCreateFolder,
  onClose,
}: {
  displayName: string;
  prefix: string;
  path: string;
  error: string | null;
  missingPath: string | null;
  submitting: boolean;
  onDisplayNameChange: (value: string) => void;
  onPrefixChange: (value: string) => void;
  onPathChange: (value: string) => void;
  onSubmit: () => void;
  onCreateFolder: () => void;
  onClose: () => void;
}) {
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [onClose]);
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--color-modal-backdrop)]"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="flex w-full max-h-[calc(100vh-1rem)] flex-col overflow-hidden border border-[var(--color-border-default)] bg-[var(--color-bg-base)] p-4 shadow-modal sm:max-h-[calc(100vh-2rem)] sm:w-full sm:max-w-md sm:p-5"
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            onSubmit();
          }
        }}
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-title font-bold uppercase tracking-label text-[var(--color-text-primary)]">
            New project
          </h2>
          <IconCloseButton label="Close new project" onClick={onClose} />
        </div>
        <label className="mb-3 flex flex-col gap-1">
          <span className="text-[var(--color-text-secondary)]">Display name</span>
          <input
            aria-label="Project display name"
            autoFocus
            className={INPUT_CLASS}
            onChange={(event) => onDisplayNameChange(event.target.value)}
            placeholder="e.g. Spur Web"
            value={displayName}
          />
        </label>
        <label className="mb-3 flex flex-col gap-1">
          <span className="text-[var(--color-text-secondary)]">Session prefix</span>
          <input
            aria-label="Project session prefix"
            className={INPUT_CLASS}
            onChange={(event) => onPrefixChange(event.target.value)}
            placeholder="letters, digits, _ or -"
            value={prefix}
          />
        </label>
        <label className="mb-3 flex flex-col gap-1">
          <span className="text-[var(--color-text-secondary)]">Project path (optional)</span>
          <input
            aria-label="Project path"
            className={INPUT_CLASS}
            onChange={(event) => onPathChange(event.target.value)}
            placeholder="/absolute/path/to/repo (optional)"
            value={path}
          />
        </label>
        {error ? (
          <p
            className="mb-3 border border-[var(--color-status-error)] bg-[var(--color-status-error)]/10 px-2.5 py-1.5 text-[var(--color-status-error)]"
            role="alert"
          >
            {error}
          </p>
        ) : null}
        {missingPath ? (
          <div
            className="mb-3 flex flex-col gap-2 border border-[var(--color-status-attention)] bg-[var(--color-status-attention)]/10 px-2.5 py-1.5 text-[var(--color-status-attention)]"
            role="alert"
          >
            <span>Folder doesn&apos;t exist. Create it?</span>
            <button
              className="self-start bg-[var(--color-accent)] px-3 py-1 font-bold uppercase text-[var(--color-text-inverse)] transition hover:bg-[var(--color-accent-hover)] disabled:cursor-not-allowed disabled:opacity-50"
              disabled={submitting}
              onClick={onCreateFolder}
              type="button"
            >
              Create folder &amp; continue
            </button>
          </div>
        ) : null}
        <div className="flex justify-end gap-2">
          <button
            className="border border-[var(--color-border-default)] px-3 py-1.5 font-bold uppercase text-[var(--color-text-secondary)] transition hover:text-[var(--color-text-primary)]"
            onClick={onClose}
            type="button"
          >
            Cancel
          </button>
          <button
            aria-busy={submitting || undefined}
            aria-label={submitting ? "Creating project" : undefined}
            className="bg-[var(--color-accent)] px-3 py-1.5 font-bold uppercase text-[var(--color-text-inverse)] transition hover:bg-[var(--color-accent-hover)] disabled:cursor-not-allowed disabled:opacity-50"
            disabled={submitting}
            onClick={onSubmit}
            type="button"
          >
            <BusyContent busy={submitting}>Create</BusyContent>
          </button>
        </div>
      </div>
    </div>
  );
}

function EditProjectModal({
  project,
  displayName,
  prefix,
  path,
  error,
  submitting,
  deleting,
  onDisplayNameChange,
  onPrefixChange,
  onPathChange,
  onSubmit,
  onDelete,
  onClose,
}: {
  project: ProjectInfo;
  displayName: string;
  prefix: string;
  path: string;
  error: string | null;
  submitting: boolean;
  deleting: boolean;
  onDisplayNameChange: (value: string) => void;
  onPrefixChange: (value: string) => void;
  onPathChange: (value: string) => void;
  onSubmit: () => void;
  onDelete: () => void;
  onClose: () => void;
}) {
  const editable = !project.configured && project.kind !== "shepherd";
  const deletable = project.kind !== "shepherd";
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const deleteLabel = project.configured ? "Disconnect" : "Delete";

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (confirmDeleteOpen) {
          setConfirmDeleteOpen(false);
          return;
        }
        onClose();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [confirmDeleteOpen, onClose]);

  useEffect(() => {
    setConfirmDeleteOpen(false);
  }, [project.id]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--color-modal-backdrop)]"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        aria-labelledby="edit-project-title"
        aria-modal="true"
        className="flex w-full max-h-[calc(100vh-1rem)] flex-col overflow-hidden border border-[var(--color-border-default)] bg-[var(--color-bg-base)] p-4 shadow-modal sm:max-h-[calc(100vh-2rem)] sm:w-full sm:max-w-md sm:p-5"
        role="dialog"
      >
        <div className="mb-4 flex items-center justify-between">
          <h2
            className="text-title font-bold uppercase tracking-label text-[var(--color-text-primary)]"
            id="edit-project-title"
          >
            Project settings
          </h2>
          <IconCloseButton label="Close project settings" onClick={onClose} />
        </div>
        <label className="mb-3 flex flex-col gap-1">
          <span className="text-[var(--color-text-secondary)]">Display name</span>
          <input
            aria-label="Edit project display name"
            className={INPUT_CLASS}
            disabled={!editable}
            onChange={(event) => onDisplayNameChange(event.target.value)}
            value={displayName}
          />
        </label>
        <label className="mb-3 flex flex-col gap-1">
          <span className="text-[var(--color-text-secondary)]">Session prefix</span>
          <input
            aria-label="Edit project session prefix"
            className={INPUT_CLASS}
            disabled={!editable}
            onChange={(event) => onPrefixChange(event.target.value)}
            value={prefix}
          />
        </label>
        <label className="mb-3 flex flex-col gap-1">
          <span className="text-[var(--color-text-secondary)]">Project path</span>
          <input
            aria-label="Edit project path"
            className={INPUT_CLASS}
            disabled={!editable}
            onChange={(event) => onPathChange(event.target.value)}
            value={path}
          />
        </label>
        {project.configured ? (
          <p className="mb-3 text-[var(--color-text-tertiary)]">
            Configured projects are edited in spur.yaml.
          </p>
        ) : null}
        {project.kind === "shepherd" ? (
          <p className="mb-3 text-[var(--color-text-tertiary)]">
            Shepherd is built in and cannot be edited or deleted.
          </p>
        ) : null}
        {error ? <p className="mb-3 text-[var(--color-status-error)]">{error}</p> : null}
        {confirmDeleteOpen ? (
          <div
            className="mb-3 flex flex-col gap-2 border border-[var(--color-status-error)] bg-[var(--color-status-error)]/10 px-2.5 py-1.5 text-[var(--color-status-error)]"
            role="alert"
          >
            <span>
              {project.configured ? `Disconnect ${project.name}?` : `Delete ${project.name}?`}
            </span>
            <div className="flex flex-wrap gap-2">
              <button
                className="border border-[var(--color-border-strong)] px-3 py-1.5 font-bold uppercase text-[var(--color-text-secondary)] transition hover:text-[var(--color-text-primary)]"
                disabled={deleting}
                onClick={() => setConfirmDeleteOpen(false)}
                type="button"
              >
                Cancel {deleteLabel}
              </button>
              <button
                aria-busy={deleting || undefined}
                aria-label={deleting ? `${deleteLabel} in progress` : undefined}
                className="inline-flex items-center gap-1.5 border border-[var(--color-status-error)] px-3 py-1.5 font-bold uppercase text-[var(--color-status-error)] transition hover:bg-[var(--color-bg-surface)] disabled:cursor-not-allowed disabled:opacity-50"
                disabled={deleting}
                onClick={onDelete}
                type="button"
              >
                <BusyContent busy={deleting}>
                  <IconTrash />
                  {`Confirm ${deleteLabel}`}
                </BusyContent>
              </button>
            </div>
          </div>
        ) : null}
        <div className="mt-auto flex flex-wrap items-center justify-between gap-2 pt-2">
          {deletable ? (
            <button
              className="inline-flex items-center gap-1.5 border border-[var(--color-status-error)] px-3 py-1.5 font-bold uppercase text-[var(--color-status-error)] transition hover:bg-[var(--color-bg-surface)] disabled:cursor-not-allowed disabled:opacity-50"
              disabled={deleting || confirmDeleteOpen}
              onClick={() => setConfirmDeleteOpen(true)}
              type="button"
            >
              <IconTrash />
              {deleteLabel}
            </button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <button
              className="border border-[var(--color-border-strong)] px-3 py-1.5 font-bold uppercase text-[var(--color-text-secondary)] transition hover:text-[var(--color-text-primary)]"
              onClick={onClose}
              type="button"
            >
              Cancel
            </button>
            {editable ? (
              <button
                aria-busy={submitting || undefined}
                aria-label={submitting ? "Saving project" : undefined}
                className="bg-[var(--color-accent)] px-3 py-1.5 font-bold uppercase text-[var(--color-text-inverse)] transition hover:bg-[var(--color-accent-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                disabled={submitting}
                onClick={onSubmit}
                type="button"
              >
                <BusyContent busy={submitting}>Save</BusyContent>
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

export function Dashboard() {
  // Initialized empty rather than read from `window.location.search` at render
  // time: the server always renders "", so a non-empty client-side first
  // render would be a hydration text mismatch. The layout effect below is the
  // only path that populates these, restoring both together pre-paint. This
  // removes the mismatch these two states used to contribute — it is not a
  // whole-component guarantee: `readCollapsedCategories` and the
  // `activeTagFilters` initializer further below still read localStorage
  // during render. Both are unreachable pre-paint today only because they're
  // gated behind fetched-session state, not because render-time storage reads
  // are safe in general.
  const [locationSearch, setLocationSearch] = useState("");
  const [locationReady, setLocationReady] = useState(false);
  const isMobile = useMediaQuery(MOBILE_BREAKPOINT);
  const [projectId, setProjectId] = useState("");
  const { toasts, showErrorToast, dismissToast } = useToasts();
  const [openPrAction, setOpenPrAction] = useState<{
    action: "complete" | "kill";
    session: DashboardSession;
    payload: OpenPrActionRequiredPayload;
  } | null>(null);
  const [openPrActionBusy, setOpenPrActionBusy] = useState<typeof openPrAction>(null);
  const [prCheckUnavailable, setPrCheckUnavailable] = useState<{
    action: "complete" | "kill";
    session: DashboardSession;
    payload: GithubPrCheckUnavailablePayload;
  } | null>(null);
  const [prCheckUnavailableBusy, setPrCheckUnavailableBusy] =
    useState<typeof prCheckUnavailable>(null);
  const [quotaOverride, setQuotaOverride] = useState<{
    action: "restore" | "reopen";
    session: DashboardSession;
    body: Record<string, unknown>;
    payload: QuotaBlockedPayload;
  } | null>(null);
  const [quotaOverrideBusy, setQuotaOverrideBusy] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [spawnProjectId, setSpawnProjectId] = useState("");
  const [spawnPinnedProjectId, setSpawnPinnedProjectId] = useState<string | null>(null);
  const [spawnPrompt, setSpawnPrompt] = useState("");
  const [spawnAgent, setSpawnAgent] = useState<AgentName>("claude");
  const [spawnAuthChoice, setSpawnAuthChoice] = useState<SpawnAuthChoice>(null);
  const [spawnModel, setSpawnModel] = useState<string | null>(null);
  const [spawnModelExplicit, setSpawnModelExplicit] = useState(false);
  const [spawnReasoningIntent, setSpawnReasoningIntent] = useState<ReasoningIntent>(
    initialReasoningIntent(false),
  );
  // Settled/unsettled model resolution, reported by ModelSelect itself. Submit
  // gates on this, not on `spawnModel === null` — a settled-empty catalog
  // also has a null model but is a valid, submittable state.
  const [spawnModelResolved, setSpawnModelResolved] = useState(false);
  const spawnModelResolvedRef = useRef(false);
  // The model catalog's own fetch error (distinct from spawnDefaults.error
  // below); ModelSelect keeps `resolved` false while this is set, same as an
  // unresolved workspace-mode default, and this surfaces in the same banner.
  const [spawnModelError, setSpawnModelError] = useState<string | null>(null);
  const [dismissedSpawnModelError, setDismissedSpawnModelError] = useState<string | null>(null);
  function updateSpawnModelResolution(resolved: boolean, error: string | null) {
    spawnModelResolvedRef.current = resolved;
    setSpawnModelResolved(resolved);
    setSpawnModelError(error);
  }
  const [spawnSessionMode, setSpawnSessionMode] = useState<string | null>(null);
  const [spawnBranch, setSpawnBranch] = useState("");
  const [spawnPreflightBatchId, setSpawnPreflightBatchId] = useState<string | null>(null);
  const spawnPreflightBatchIdRef = useRef<string | null>(null);
  const spawnPreflightOwnerRef = useRef({ project: "", queue: Promise.resolve() });
  const spawnPreviewAccountGenerationRef = useRef(0);
  const spawnPreviewDeferredRef = useRef(false);
  const [spawnPreviewResume, setSpawnPreviewResume] = useState(0);
  const [spawnPreflightUsage, setSpawnPreflightUsage] =
    useState<SpurPreflightTokenUsageView | null>(null);
  const [spawnPreflightStatus, setSpawnPreflightStatus] = useState<"idle" | "pending" | "error">(
    "idle",
  );
  useEffect(() => {
    spawnPreflightBatchIdRef.current = spawnPreflightBatchId;
  }, [spawnPreflightBatchId]);
  const spawnBranchExplicitRef = useRef(false);
  const [spawnBranchStatus, setSpawnBranchStatus] = useState<{
    projectId: string;
    branch: string;
    status: BranchExistsResponse;
  } | null>(null);
  const spawnBranchStatusRef = useRef(spawnBranchStatus);
  const [spawnPlanMode, setSpawnPlanMode] = useState(false);
  const [spawnSelfDestruct, setSpawnSelfDestruct] = useState(false);
  const [spawnSelfDestructConditions, setSpawnSelfDestructConditions] = useState("");
  const [spawnSteps, setSpawnSteps] = useState<{ id: number; value: string }[]>([]);
  const [spawnWorkspaceChoice, setSpawnWorkspaceChoice] = useState<{
    projectId: string;
    mode: WorkspaceMode;
  } | null>(null);
  const spawnWorkspaceModeAuto = spawnWorkspaceChoice?.projectId !== spawnProjectId;
  const [spawnDefaultBranch, setSpawnDefaultBranch] = useState("");
  const [spawnError, setSpawnError] = useState<string | null>(null);
  /** The spawnError text of an account_cooldown refusal eligible for forced retry. */
  const [spawnQuotaError, setSpawnQuotaError] = useState<string | null>(null);
  const [spawnForcing, setSpawnForcing] = useState(false);
  const spawnFiles = useSpawnAttachments(setSpawnError);
  const resetSpawnAttachments = spawnFiles.reset;
  const [spawning, setSpawning] = useState(false);
  const spawningRef = useRef(false);
  const [spawnTrackerUrl, setSpawnTrackerUrl] = useState<string | null>(null);
  const [spawnTrackerLabel, setSpawnTrackerLabel] = useState<string>();
  const [spawnTakeSessionId, setSpawnTakeSessionId] = useState<string | null>(null);
  const spawnTakeSessionIdRef = useRef<string | null>(null);
  const [spawnTakeReceiptDismissed, setSpawnTakeReceiptDismissed] = useState(false);
  const [spawnDraftRestored, setSpawnDraftRestored] = useState(false);
  const [spawnRestoredTake, setSpawnRestoredTake] = useState(false);
  const canClearRestoredTake = spawnRestoredTake && spawnTrackerUrl !== null;
  const [spawnOpen, setSpawnOpen] = useState(false);
  const spawnPromptRef = useRef<HTMLTextAreaElement>(null);
  const spawnHistory = useInputHistory(SPAWN_PROMPT_HISTORY_STORAGE_KEY);
  const voice = useVoiceInput({
    contextKey: "spawn",
    inline: true,
    onTranscribed: (text) => {
      if (!spawningRef.current) {
        setSpawnPrompt((current) => (current.trim() ? `${current}\n${text}` : text));
      }
    },
  });
  const searchVoice = useVoiceInput({
    contextKey: "dashboard-search",
    onTranscribed: setSearchQuery,
  });
  const [collapsedLevels, setCollapsedLevels] = useState(readCollapsedCategories);
  const toggleCollapsed = useCallback((level: AttentionLevel) => {
    setCollapsedLevels((current) => {
      const next = new Set(current);
      if (next.has(level)) next.delete(level);
      else next.add(level);
      window.localStorage.setItem(COLLAPSED_CATEGORIES_STORAGE_KEY, JSON.stringify([...next]));
      return next;
    });
  }, []);
  // Absence of a stored flag means collapsed, so every user starts collapsed.
  const [backlogExpanded, setBacklogExpanded] = useState(
    () =>
      typeof window !== "undefined" &&
      window.localStorage.getItem(BACKLOG_EXPANDED_STORAGE_KEY) === "1",
  );
  const toggleBacklog = useCallback(() => {
    const next = !backlogExpanded;
    window.localStorage.setItem(BACKLOG_EXPANDED_STORAGE_KEY, next ? "1" : "0");
    setBacklogExpanded(next);
  }, [backlogExpanded]);
  const [activeStatFilter, setActiveStatFilter] = useState<AttentionLevel | null>(null);
  const [agentFilter, setAgentFilter] = useState<AgentName[]>([]);
  // Not persisted: PR readiness is remote state that flips without user
  // action, so a persisted "empty dashboard" on next load would have no
  // user-visible cause — unlike user-authored tags. Matches the
  // un-persisted `activeStatFilter` above.
  const [prReadyOnly, setPrReadyOnly] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [cronOpen, setCronOpen] = useState(false);
  const [activeTagFilters, setActiveTagFilters] = useState<string[]>(() => {
    if (typeof window === "undefined") return [];
    const stored = window.localStorage.getItem(TAG_FILTERS_STORAGE_KEY);
    if (stored) {
      try {
        const parsed: unknown = JSON.parse(stored);
        if (Array.isArray(parsed)) {
          const tags = parsed
            .filter((item): item is string => typeof item === "string")
            .map((item) => item.trim())
            .filter((item) => item.length > 0);
          if (tags.length > 0) return tags;
        }
      } catch {
        // Corrupt JSON — fall through to the legacy key below.
      }
    }
    // Reached when the new key is absent, empty, or invalid: a still-valid
    // legacy single-tag value must not be lost before its one-time migration.
    const legacy = window.localStorage.getItem(LEGACY_TAG_FILTER_STORAGE_KEY)?.trim();
    return legacy ? [legacy] : [];
  });
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (activeTagFilters.length > 0) {
      window.localStorage.setItem(TAG_FILTERS_STORAGE_KEY, JSON.stringify(activeTagFilters));
    } else {
      window.localStorage.removeItem(TAG_FILTERS_STORAGE_KEY);
    }
  }, [activeTagFilters]);
  // One-time migration cleanup: the legacy single-tag key is read once in the
  // initializer above, then dropped on mount so it never lingers.
  useEffect(() => {
    if (typeof window === "undefined") return;
    window.localStorage.removeItem(LEGACY_TAG_FILTER_STORAGE_KEY);
  }, []);
  const selectStatFilter = (level: AttentionLevel | null) =>
    setActiveStatFilter((current) => (current === level ? null : level));
  const toggleAgentFilter = (agent: AgentName) =>
    setAgentFilter((current) =>
      current.includes(agent) ? current.filter((name) => name !== agent) : [...current, agent],
    );
  const clearTagFilters = () => setActiveTagFilters([]);
  const clearAgentFilters = () => setAgentFilter([]);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [newProjectDisplayName, setNewProjectDisplayName] = useState("");
  const [newProjectPrefix, setNewProjectPrefix] = useState("");
  const [newProjectPath, setNewProjectPath] = useState("");
  const [newProjectError, setNewProjectError] = useState<string | null>(null);
  const [newProjectMissingPath, setNewProjectMissingPath] = useState<string | null>(null);
  const [newProjectSubmitting, setNewProjectSubmitting] = useState(false);
  const [editingProject, setEditingProject] = useState<ProjectInfo | null>(null);
  const [editProjectDisplayName, setEditProjectDisplayName] = useState("");
  const [editProjectPrefix, setEditProjectPrefix] = useState("");
  const [editProjectPath, setEditProjectPath] = useState("");
  const [editProjectError, setEditProjectError] = useState<string | null>(null);
  const [editProjectSubmitting, setEditProjectSubmitting] = useState(false);
  const [editProjectDeleting, setEditProjectDeleting] = useState(false);
  const [projectActionError, setProjectActionError] = useState<string | null>(null);

  // Restore locationSearch + projectId from the URL in a layout effect, not a
  // passive effect: layout effects flush before the browser paints, so the
  // project name is correct on the first paint AFTER hydration, instead of
  // one extra frame of "All Projects" while a passive effect chain catches
  // up. (The very first frame — the raw SSR HTML before hydration runs — is
  // always "All Projects" regardless; that's an accepted, out-of-scope SSR
  // characteristic, not something this effect can change.) The render-time
  // initial state stays "" (above) so the server's first render and the
  // client's first render still agree — no hydration mismatch — and this
  // effect only runs after that hydration has already committed
  // successfully.
  useLayoutEffect(() => {
    if (typeof window === "undefined") return;
    const syncFromLocation = () => {
      const search = readLocationSearch();
      setLocationSearch(search);
      setProjectId(new URLSearchParams(search).get("project")?.trim() ?? "");
    };
    syncFromLocation();
    setLocationReady(true);
    window.addEventListener("popstate", syncFromLocation);
    return () => {
      window.removeEventListener("popstate", syncFromLocation);
    };
  }, []);

  const requestedTerminalSessionId = useMemo(
    () => getTerminalQuerySessionId(new URLSearchParams(locationSearch)),
    [locationSearch],
  );

  const queryClient = useQueryClient();
  const [tags, tagVersion] = useSessionTags(queryClient);
  useEffect(() => tags.subscribeToErrors(showErrorToast), [tags, showErrorToast]);
  const answerVersion = useRequestAnswers();
  const showHistory = activeStatFilter === "done";
  const [searchForRead, setSearchForRead] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(
      () => setSearchForRead(searchQuery.trim().toLowerCase().slice(0, 512)),
      220,
    );
    return () => window.clearTimeout(timer);
  }, [searchQuery]);
  const sessionsQueryKey = useMemo(
    () =>
      [
        "sessions",
        ...(projectId || showHistory || searchForRead
          ? [projectId, showHistory, searchForRead]
          : []),
      ] as const,
    [projectId, showHistory, searchForRead],
  );
  const activeSessionsKey = useRef(sessionsQueryKey);
  const [sessionContinuation, setSessionContinuation] = useState<{
    projectId: string;
    instanceId: string;
    sequence: number;
  } | null>(null);
  useLayoutEffect(() => {
    activeSessionsKey.current = sessionsQueryKey;
  }, [sessionsQueryKey]);
  const lifecycleRef = useRef(new SessionLifecycleConsumer());
  const sessionsReadMsRef = useRef(0);
  const sessionsErrorBaselineRef = useRef(0);
  const sessionsFailures = (state: {
    dataUpdatedAt: number;
    errorUpdatedAt: number;
    errorUpdateCount: number;
  }) => {
    if (state.dataUpdatedAt >= state.errorUpdatedAt) {
      sessionsErrorBaselineRef.current = state.errorUpdateCount;
    }
    return state.errorUpdateCount - sessionsErrorBaselineRef.current;
  };
  const [lifecycleVersion, setLifecycleVersion] = useState(0);
  const publishTransitions = () => setLifecycleVersion((version) => version + 1);
  const {
    data,
    isPending,
    isPlaceholderData,
    isFetching: sessionsFetching,
    error: sessionsError,
  } = useQuery<DashboardSessionsSnapshot>({
    queryKey: sessionsQueryKey,
    enabled: locationReady,
    // Preserve request projection identity so definite failures can restore the raw snapshot.
    structuralSharing: false,
    queryFn: async ({ signal }) => {
      const startedAt = Date.now();
      const tagRead = tags.beginRead();
      let read = lifecycleRef.current.beginRead();
      let superseded = false;
      const previous = queryClient.getQueryData<DashboardSessionsSnapshot>(sessionsQueryKey);
      let progressive = !showHistory && previous?.nextCursor !== null;
      let observed: SpurSessionView[] = [];
      let continuationSeen = false;
      const acceptPage = (result: SpurSessionsResponse) => {
        signal.throwIfAborted();
        const consumer = lifecycleRef.current;
        const rows = consumer.accept(result.lifecycleInstanceId ?? "", result.sessions, read);
        if (!rows) {
          superseded = true;
          throw new Error("Session read superseded");
        }
        if (read.generation !== consumer.generation) read = consumer.beginRead();
        publishTransitions();
        tags.observe(
          result.lifecycleInstanceId,
          rows.filter((row, index) => row === result.sessions[index]),
          tagRead,
        );
        for (const row of rows) requestAnswers.observe(row);
        return rows.map((row) => tags.projectSnapshot(requestAnswers.project(row)));
      };
      const historyScope = [...CLOSED_SESSIONS_QUERY_KEY, projectId, searchForRead] as const;
      const readClosedBoard = async (
        boardSignal: AbortSignal,
        instanceId?: string,
      ): Promise<DashboardSessionsSnapshot> => {
        const all = await readDashboardSessions(projectId, searchForRead, "all", boardSignal, {
          checkHistory: true,
        });
        if (instanceId && all.lifecycleInstanceId !== instanceId)
          throw new Error("Spur restarted during the session read");
        return { ...all, sessions: acceptPage(all), completeHistory: true };
      };
      try {
        if (
          showHistory &&
          (!previous || !queryClient.getQueryData([...historyScope, previous.lifecycleInstanceId]))
        ) {
          const board = await readClosedBoard(signal);
          queryClient.setQueryData([...historyScope, board.lifecycleInstanceId], {
            revision: board.historyRevision,
            sessions: board.sessions.filter(isTerminalSession),
          });
          return board;
        }
        const result = await readDashboardSessions(projectId, searchForRead, "active", signal, {
          checkHistory: showHistory,
          onPage: (page) => {
            if (projectId && !showHistory && page.nextCursor && !continuationSeen) {
              continuationSeen = true;
              if (activeSessionsKey.current === sessionsQueryKey)
                setSessionContinuation({
                  projectId,
                  instanceId: page.lifecycleInstanceId,
                  sequence: read.sequence,
                });
            }
            if (!showHistory && previous?.lifecycleInstanceId !== page.lifecycleInstanceId)
              progressive = true;
            if (!progressive) return;
            observed = mergeDashboardRows(observed, acceptPage(page));
            if (page.nextCursor) {
              const tail =
                previous?.lifecycleInstanceId === page.lifecycleInstanceId ? previous.sessions : [];
              queryClient.setQueryData(
                sessionsQueryKey,
                { ...page, sessions: mergeDashboardRows(tail, observed) },
                { updatedAt: 0 },
              );
            }
          },
        });
        const active = progressive ? observed : acceptPage(result);
        if (!showHistory) return { ...result, sessions: active, activeReadSequence: read.sequence };
        if (previous && previous.lifecycleInstanceId !== result.lifecycleInstanceId) {
          queryClient.removeQueries({
            queryKey: [...historyScope, previous.lifecycleInstanceId],
            exact: true,
          });
        }
        const historyKey = [...historyScope, result.lifecycleInstanceId] as const;
        const cachedHistory = queryClient.getQueryData<{
          revision: string | undefined;
          sessions: SpurSessionView[];
        }>(historyKey);
        const activeIds = new Set(active.map((row) => row.id));
        const lostActiveRow =
          previous?.lifecycleInstanceId === result.lifecycleInstanceId &&
          previous.sessions.some((row) => !isTerminalSession(row) && !activeIds.has(row.id));
        if (cachedHistory && (lostActiveRow || cachedHistory.revision !== result.historyRevision)) {
          await queryClient.invalidateQueries({
            queryKey: historyKey,
            exact: true,
            refetchType: "none",
          });
        }
        let refreshedBoard: DashboardSessionsSnapshot | undefined;
        const history = await queryClient.fetchQuery({
          queryKey: historyKey,
          staleTime: Infinity,
          gcTime: Infinity,
          retry: false,
          queryFn: async ({ signal: historySignal }) => {
            const all = await readClosedBoard(
              AbortSignal.any([signal, historySignal]),
              result.lifecycleInstanceId,
            );
            refreshedBoard = all;
            return {
              revision: all.historyRevision,
              sessions: all.sessions.filter(isTerminalSession),
            };
          },
        });
        signal.throwIfAborted();
        return (
          refreshedBoard ?? {
            ...result,
            sessions: mergeDashboardRows(history.sessions, active),
            completeHistory: true,
          }
        );
      } catch (error) {
        if (superseded && !signal.aborted) {
          const current = queryClient.getQueryData<DashboardSessionsSnapshot>(sessionsQueryKey);
          if (current) return current;
        }
        throw error;
      } finally {
        sessionsReadMsRef.current = Date.now() - startedAt;
      }
    },
    // Consecutive final failures = errorUpdateCount since the last success
    // (it bumps once per final failure; retry attempts do not count). Backoff and
    // slow-read spacing share nextPollDelayMs with the other pollers.
    refetchInterval: (query) =>
      nextPollDelayMs(
        SESSIONS_POLL_INTERVAL_MS,
        sessionsFailures(query.state),
        sessionsReadMsRef.current,
      ),
    refetchIntervalInBackground: false,
    // A tab returning from hidden refetches at once, except while polls are
    // failing: then the backoff schedule decides, so focus cannot bypass it.
    refetchOnWindowFocus: (query) => sessionsFailures(query.state) === 0,
    placeholderData: (previous, query) =>
      (query?.queryKey[1] ?? "") === projectId && (query?.queryKey[2] ?? false) === showHistory
        ? previous
        : undefined,
  });
  useEffect(() => {
    if (!showHistory) return;
    return () => {
      queryClient.removeQueries({
        queryKey: [...CLOSED_SESSIONS_QUERY_KEY, projectId, searchForRead],
      });
      void queryClient.invalidateQueries({
        queryKey: sessionsQueryKey,
        exact: true,
        refetchType: "none",
      });
    };
  }, [projectId, queryClient, searchForRead, sessionsQueryKey, showHistory]);
  const projectsQuery = useQuery({
    queryKey: PROJECTS_QUERY_KEY,
    queryFn: ({ signal }) => readDashboardResource<ProjectInfo>("/api/projects", signal),
    refetchInterval: 15_000,
  });
  const facetQuery = useQuery({
    queryKey: ["dashboard-project-facets", searchForRead],
    queryFn: async ({ signal }) => {
      const read = tags.beginRead();
      const snapshot = await readDashboardSessions("", searchForRead, "active", signal);
      tags.observe(snapshot.lifecycleInstanceId, snapshot.sessions, read);
      return { ...snapshot, sessions: snapshot.sessions.map((row) => tags.projectSnapshot(row)) };
    },
    enabled: filtersOpen && !!projectId,
  });
  useEffect(
    () =>
      requestAnswers.subscribe(() => {
        queryClient.setQueryData<DashboardSessionsSnapshot>(
          sessionsQueryKey,
          (current) =>
            current && {
              ...current,
              sessions: current.sessions.map((row) => requestAnswers.project(row)),
            },
        );
      }),
    [queryClient, sessionsQueryKey],
  );
  useEffect(() => {
    for (const id of lifecycleRef.current.takeExpired())
      showErrorToast(`Session ${id} did not confirm the change`);
  }, [lifecycleVersion, showErrorToast]);
  const rawSessions = data?.sessions ?? [];
  const effectiveRawSessions = useMemo(
    () =>
      lifecycleRef.current
        .project(rawSessions)
        .map((row) => tags.projectSnapshot(requestAnswers.project(row))),
    [answerVersion, lifecycleVersion, rawSessions, tags, tagVersion],
  );
  const readingSessionPages = sessionsFetching && !!data?.nextCursor;
  const backlogOwners = useMemo(
    () =>
      readingSessionPages
        ? null
        : effectiveRawSessions
            .filter((row) => row.project === projectId && isBacklogOwnerState(row.state))
            .map((row) => row.id)
            .sort(),
    [effectiveRawSessions, projectId, readingSessionPages],
  );
  // A new owner can claim work in its full prompt, beyond the summary preview.
  // Bind availability to the observed owners and recheck once the pages settle.
  const backlogQuery = useQuery({
    queryKey: [...BACKLOG_QUERY_KEY, projectId, lifecycleRef.current.instanceId, backlogOwners],
    queryFn: ({ signal }) =>
      readDashboardResource<AvailableBacklogItem>(
        `/api/backlog?${new URLSearchParams({ project: projectId })}`,
        signal,
      ),
    enabled: !!projectId && !readingSessionPages,
    staleTime: 0,
    refetchInterval: 15_000,
    placeholderData: (previous, query) => (query?.queryKey[1] === projectId ? previous : undefined),
  });
  const legacyBacklog = backlogQuery.data === undefined && data?.backlog !== undefined;
  // Warm traversals retain the last complete snapshot while a continuation is
  // pending. Its owner set cannot validate Take against a page still in flight.
  const awaitingOwners =
    sessionContinuation?.projectId === projectId &&
    sessionContinuation.instanceId === lifecycleRef.current.instanceId &&
    (data?.activeReadSequence ?? 0) < sessionContinuation.sequence;
  const canTakeBacklog =
    !readingSessionPages &&
    !awaitingOwners &&
    (legacyBacklog ||
      (!backlogQuery.isPlaceholderData && !backlogQuery.isFetching && !backlogQuery.isError));
  const availableBacklog = backlogQuery.data ?? data?.backlog ?? [];
  const projects = projectsQuery.data ?? data?.projects ?? [];
  // Single shared catalog source (react-query key ["tag-catalog"]) so the
  // dashboard dots popover and the detail chips popover dedupe on one cache.
  const tagCatalog = useTagCatalog();
  // Self-heal the persisted filter: once the catalog loads, drop any selected
  // tag that no longer exists in it (deleted tag or corrupted localStorage),
  // so a stale entry can't keep the trigger active with no way to uncheck it.
  useEffect(() => {
    if (tagCatalog.length === 0) return;
    const known = new Set(tagCatalog.map((tag) => tag.name));
    setActiveTagFilters((current) => {
      const pruned = current.filter((name) => known.has(name));
      return pruned.length === current.length ? current : pruned;
    });
  }, [tagCatalog]);
  const loading = isPending;
  const projectsKnown = projectsQuery.data !== undefined || data?.projects !== undefined;
  const readErrorToasts = useRef(new Map<string, { id: number; message: string }>());
  const { phase: versionSwitchPhase } = useVersionSwitch();
  const { phase: backendPhase } = useBackendConnection();

  // Outage polls back off up to 8x; a recovered backend must not wait that
  // out. The refetch succeeds, which also resets the failure baseline. The
  // tag catalog reloads too, or tags render grey until the next page load.
  const previousBackendPhaseRef = useRef(backendPhase);
  useEffect(() => {
    const recovered =
      previousBackendPhaseRef.current === "disconnected" && backendPhase === "connected";
    previousBackendPhaseRef.current = backendPhase;
    if (!recovered) return;
    void queryClient.invalidateQueries({ queryKey: ["sessions"] });
    void queryClient.invalidateQueries({ queryKey: PROJECTS_QUERY_KEY });
    void queryClient.invalidateQueries({ queryKey: BACKLOG_QUERY_KEY });
    void queryClient.invalidateQueries({ queryKey: tagCatalogQueryKey });
  }, [backendPhase, queryClient]);

  useEffect(() => {
    // The daemon is expected to be unreachable while a version switch is in
    // flight, or while the backend-connection gate is showing its own
    // blocking overlay.
    const suppressed =
      versionSwitchPhase === "switching" ||
      versionSwitchPhase === "done" ||
      backendPhase === "disconnected";
    for (const [label, error] of [
      ["sessions", sessionsError],
      ["projects", data?.projects === undefined ? projectsQuery.error : null],
      ["backlog", data?.backlog === undefined ? backlogQuery.error : null],
    ] as const) {
      const current = readErrorToasts.current.get(label);
      const fallback = `Failed to load Spur ${label}`;
      const message =
        suppressed || !error
          ? null
          : label === "sessions"
            ? errorMessage(error, fallback)
            : `${fallback}. Retrying automatically.`;
      if (message === (current?.message ?? null)) continue;
      if (current) dismissToast(current.id);
      if (message) readErrorToasts.current.set(label, { id: showErrorToast(message), message });
      else readErrorToasts.current.delete(label);
    }
  }, [
    backendPhase,
    backlogQuery.error,
    data?.backlog,
    data?.projects,
    dismissToast,
    projectsQuery.error,
    sessionsError,
    showErrorToast,
    versionSwitchPhase,
  ]);

  const filterProjectOptions = useMemo(() => [...projects].sort(sortProjects), [projects]);

  const projectNameMap = useMemo(
    () => buildSessionProjectLabelMap(projects, effectiveRawSessions),
    [effectiveRawSessions, projects],
  );

  const allSessions = useMemo(
    () =>
      effectiveRawSessions.map((session) =>
        toDashboardSession(session, projectNameMap.get(session.project)),
      ),
    [effectiveRawSessions, projectNameMap],
  );

  const projectSessions = useMemo(
    () =>
      projectId ? allSessions.filter((session) => session.projectId === projectId) : allSessions,
    [allSessions, projectId],
  );

  // Only surface tags in the filter that are actually applied to sessions in
  // the current project scope; an unused configured tag would just filter to
  // nothing, so it should not appear as an option at all.
  const filterTagCatalog = useMemo(() => {
    const present = new Set(projectSessions.flatMap((session) => session.tags));
    return tagCatalog.filter((tag) => present.has(tag.name));
  }, [projectSessions, tagCatalog]);

  const tagFilteredSessions = useMemo(() => {
    if (activeTagFilters.length === 0) return projectSessions;
    const keys = new Set(
      projectSessions
        .filter((s) => activeTagFilters.some((t) => s.tags.includes(t)))
        .map((s) => s.deskKey),
    );
    return projectSessions.filter((s) => keys.has(s.deskKey));
  }, [projectSessions, activeTagFilters]);

  const agentFilteredSessions = useMemo(() => {
    if (agentFilter.length === 0) return tagFilteredSessions;
    const keys = new Set(
      tagFilteredSessions.filter((s) => agentFilter.includes(s.agent)).map((s) => s.deskKey),
    );
    return tagFilteredSessions.filter((s) => keys.has(s.deskKey));
  }, [tagFilteredSessions, agentFilter]);

  // One review-link URL per session (undefined when a session has no GitHub
  // or GitLab review link). usePrReadyUrls filters to GitHub-only itself and
  // only fetches while prReadyOnly is true.
  const reviewUrls = useMemo(
    () =>
      agentFilteredSessions
        .map((session) => sessionReviewUrl(session))
        .filter((url): url is string => Boolean(url)),
    [agentFilteredSessions],
  );
  const prReady = usePrReadyUrls(reviewUrls, prReadyOnly);

  const prReadyFilteredSessions = useMemo(() => {
    if (!prReadyOnly || !prReady.loaded) return agentFilteredSessions;
    const keys = new Set(
      agentFilteredSessions
        .filter((s) => {
          const url = sessionReviewUrl(s);
          return url ? prReady.ready.has(url) : false;
        })
        .map((s) => s.deskKey),
    );
    return agentFilteredSessions.filter((s) => keys.has(s.deskKey));
  }, [agentFilteredSessions, prReadyOnly, prReady]);

  const sessions = useMemo(() => {
    if (!searchQuery.trim()) return prReadyFilteredSessions;
    const narrowed = prReadyFilteredSessions.filter((session) =>
      matchesSessionSearch(session, searchQuery),
    );
    const keys = new Set(narrowed.map((s) => s.deskKey));
    return prReadyFilteredSessions.filter((s) => keys.has(s.deskKey));
  }, [prReadyFilteredSessions, searchQuery]);

  const visibleBacklog = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const matchPrompt = backlogQuery.data === undefined;
    return availableBacklog.filter((item) => {
      if (projectId && item.projectId !== projectId) return false;
      if (isBacklogItemActivelyWorked(item, allSessions, { matchPrompt })) return false;
      if (!q) return true;
      return (
        item.key.toLowerCase().includes(q) ||
        item.title.toLowerCase().includes(q) ||
        item.projectId.toLowerCase().includes(q)
      );
    });
  }, [availableBacklog, allSessions, backlogQuery.data, projectId, searchQuery]);

  const deskCollapsedRows = useMemo(() => collapseDeskRows(sessions), [sessions]);

  const grouped = useMemo(() => {
    const lanes: Record<AttentionLevel, DeskCollapsedRow[]> = {
      error: [],
      rate_limited: [],
      respond: [],
      working: [],
      pending: [],
      completed: [],
      stopped: [],
      done: [],
    };

    for (const row of deskCollapsedRows) {
      lanes[row.lane].push(row);
    }

    return lanes;
  }, [deskCollapsedRows]);

  const stats = useMemo(
    () => ({
      error: grouped.error.length,
      rate_limited: grouped.rate_limited.length,
      respond: grouped.respond.length,
      working: grouped.working.length,
      pending: grouped.pending.length,
      completed: grouped.completed.length,
      stopped: grouped.stopped.length,
      done: grouped.done.length,
    }),
    [grouped],
  );

  const visibleLevels = useMemo(
    () =>
      ATTENTION_ZONE_ORDER.filter(
        (level) =>
          grouped[level].length > 0 &&
          (activeStatFilter === null ? level !== "done" : level === activeStatFilter),
      ),
    [activeStatFilter, grouped],
  );

  const allStatusesCount = deskCollapsedRows.length;

  // Faceted counts for the Filters modal chips, all driven through
  // `buildFacetCounts` off the full, unfiltered `allSessions`: each
  // dimension excludes only itself and applies every other active filter —
  // including `prReadyOnly` — so toggling one option never zeroes out, nor
  // silently under-counts, the rest of that same section.
  const facetFilters: FacetFilterState = useMemo(
    () => ({
      projectId,
      tagFilters: activeTagFilters,
      agentFilter,
      searchQuery: searchQuery.trim(),
      prReadyOnly,
      prReady,
    }),
    [projectId, activeTagFilters, agentFilter, searchQuery, prReadyOnly, prReady],
  );

  const projectCounts = useMemo(() => {
    const facetRows =
      projectId && facetQuery.data?.lifecycleInstanceId === data?.lifecycleInstanceId
        ? facetQuery.data?.sessions
        : undefined;
    const source = facetRows
      ? [
          ...lifecycleRef.current
            .project(facetRows)
            .filter((row) => row.project !== projectId)
            .map((row) =>
              toDashboardSession(
                tags.projectSnapshot(requestAnswers.project(row)),
                projectNameMap.get(row.project),
              ),
            ),
          ...projectSessions,
        ]
      : allSessions;
    return buildFacetCounts(source, "project", facetFilters, (s) => [s.projectId]);
  }, [
    allSessions,
    facetFilters,
    projectId,
    facetQuery.data,
    data?.lifecycleInstanceId,
    projectNameMap,
    projectSessions,
    tags,
    tagVersion,
  ]);

  const allProjectsCount = useMemo(
    () => [...projectCounts.values()].reduce((total, count) => total + count, 0),
    [projectCounts],
  );

  const agentCounts = useMemo(
    () => buildFacetCounts(allSessions, "agent", facetFilters, (s) => [s.agent]),
    [allSessions, facetFilters],
  );

  const allAgentsCount = useMemo(
    () => countFacetDesks(allSessions, "agent", facetFilters),
    [allSessions, facetFilters],
  );

  const tagCounts = useMemo(
    () => buildFacetCounts(allSessions, "tag", facetFilters, (s) => s.tags),
    [allSessions, facetFilters],
  );

  const allTagsCount = useMemo(
    () => countFacetDesks(allSessions, "tag", facetFilters),
    [allSessions, facetFilters],
  );

  // Bounded by prReady.loaded (itself bounded by prReadyOnly) rather than
  // its own facet query: computing this independently of the toggle would
  // require fetching PR readiness for every session at all times, which
  // violates "while prReadyOnly is false, /api/pr-status/batch bodies carry
  // only URLs of mounted rows and badges, never unmounted sessions".
  const prReadyCount = useMemo(() => {
    if (!prReady.loaded) return 0;
    const counts = buildFacetCounts(allSessions, "prReady", facetFilters, (s) => {
      const url = sessionReviewUrl(s);
      return url && prReady.ready.has(url) ? (["ready"] as const) : [];
    });
    return counts.get("ready") ?? 0;
  }, [allSessions, facetFilters, prReady]);

  const activeFilterCount =
    (projectId ? 1 : 0) +
    (activeStatFilter !== null ? 1 : 0) +
    activeTagFilters.length +
    agentFilter.length +
    (prReadyOnly ? 1 : 0);

  const hasActiveFilters = activeFilterCount > 0 || searchQuery.trim().length > 0;

  const resetAllFilters = () => {
    setSearchQuery("");
    setActiveStatFilter(null);
    setActiveTagFilters([]);
    setAgentFilter([]);
    setPrReadyOnly(false);
    syncProjectFilter("");
  };
  const hasVisibleBacklog =
    activeStatFilter === null && projectId !== "" && visibleBacklog.length > 0;
  const hasVisibleRows = visibleLevels.length > 0 || hasVisibleBacklog;
  const sessionReadComplete =
    !isPlaceholderData &&
    data?.nextCursor === null &&
    data.lifecycleInstanceId === lifecycleRef.current.instanceId &&
    (!showHistory || data.completeHistory === true);
  const incompleteSessionRead = !!sessionsError && !sessionReadComplete;
  const waitingForRows =
    loading || (!sessionReadComplete && !incompleteSessionRead && !hasVisibleRows);
  const activeProjectName = projectId
    ? (filterProjectOptions.find((project) => project.id === projectId)?.name ?? projectId)
    : "All Projects";
  const emptyStateMessage = hasActiveFilters
    ? `No sessions match this filter${projectId ? ` in ${activeProjectName}` : ""}. Reset the filters, or spawn a new session.`
    : grouped.done.length > 0
      ? "No active sessions."
      : undefined;

  const configuredProjectOptions = useMemo(
    () => filterProjectOptions.filter((project) => project.configured),
    [filterProjectOptions],
  );
  const spawnProjectOptions = useMemo(() => {
    if (!spawnOpen) return [];
    const hasSessionList = data && !isPlaceholderData && !data.nextCursor && !searchForRead;
    const projectActivity = new Map<string, { running: number; recentAt: string }>();
    if (hasSessionList) {
      for (const session of allSessions) {
        if (projectId && projectId !== session.projectId) continue;
        const activity = projectActivity.get(session.projectId) ?? { running: 0, recentAt: "" };
        if (session.runtimeAlive) activity.running++;
        if (session.createdAt > activity.recentAt) activity.recentAt = session.createdAt;
        projectActivity.set(session.projectId, activity);
      }
    }
    return [...configuredProjectOptions]
      .sort((left, right) =>
        (projectActivity.get(right.id)?.recentAt ?? "").localeCompare(
          projectActivity.get(left.id)?.recentAt ?? "",
        ),
      )
      .map((project) => {
        const runningCount = projectActivity.get(project.id)?.running ?? 0;
        return {
          id: project.id,
          label: projectOptionLabel(project),
          ...(hasSessionList && (!projectId || projectId === project.id)
            ? { detail: runningCount ? `${runningCount} running` : "Idle" }
            : {}),
        };
      });
  }, [
    allSessions,
    configuredProjectOptions,
    data,
    isPlaceholderData,
    projectId,
    searchForRead,
    spawnOpen,
  ]);

  const selectedSpawnProject = filterProjectOptions.find(
    (project) => project.id === spawnProjectId,
  );
  const selectedSpawnProjectModes = selectedSpawnProject?.modes;
  const effectiveSessionMode = reconcileSessionMode(selectedSpawnProjectModes, spawnSessionMode);
  const spawnModeOptions = sessionModeOptions(selectedSpawnProjectModes);

  const isValidSpawnProject = (candidateProjectId: string) =>
    configuredProjectOptions.some((project) => project.id === candidateProjectId);

  const spawnTakeNeedsProject =
    spawnTrackerUrl !== null && (!projectsKnown || !isValidSpawnProject(spawnProjectId));
  const spawnTakeProjectBound = spawnTrackerUrl !== null && spawnProjectId.trim().length > 0;
  const spawnTargetProjectId = spawnTakeNeedsProject ? "" : spawnProjectId.trim();
  useLayoutEffect(() => {
    setSpawnAuthChoice((choice) => (choice === HOST_AUTH_CHOICE ? null : choice));
  }, [spawnTargetProjectId]);
  const completeSpawnModelHistory =
    spawnOpen &&
    !isPlaceholderData &&
    !searchForRead &&
    (!projectId || projectId === spawnTargetProjectId) &&
    data?.completeHistory
      ? data.sessions
      : null;
  const spawnModelHistoryProject =
    spawnOpen && completeSpawnModelHistory === null ? spawnTargetProjectId : "";
  const spawnModelHistory = useQuery({
    queryKey: ["spawn-last-used-model", spawnModelHistoryProject, spawnAgent],
    enabled: Boolean(spawnModelHistoryProject),
    queryFn: ({ signal }) =>
      readLastUsedModel(
        spawnModelHistoryProject,
        spawnAgent,
        AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      ),
    gcTime: 0,
    networkMode: "always",
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 0,
  });
  const boardLastUsedSpawnModel = useMemo(
    () =>
      completeSpawnModelHistory
        ? findLastUsedModel(completeSpawnModelHistory, spawnTargetProjectId, spawnAgent)
        : undefined,
    [completeSpawnModelHistory, spawnTargetProjectId, spawnAgent],
  );
  const lastUsedSpawnModel = completeSpawnModelHistory
    ? boardLastUsedSpawnModel
    : spawnModelHistory.isSuccess && !spawnModelHistory.isFetching
      ? (spawnModelHistory.data ?? undefined)
      : undefined;
  const spawnModelHistoryPending =
    !spawnModelExplicit && Boolean(spawnModelHistoryProject) && spawnModelHistory.isFetching;
  const spawnProjectPlaceholder = spawnTakeNeedsProject
    ? spawnTakeProjectBound
      ? `${spawnProjectId} (${projectsKnown ? "unavailable" : "checking"})`
      : "Select a project"
    : undefined;

  const resolvePreferredSpawnProjectId = () => {
    const selectedFilterProjectId =
      configuredProjectOptions.find((project) => project.id === projectId)?.id ?? "";

    if (selectedFilterProjectId) {
      return selectedFilterProjectId;
    }

    if (typeof window !== "undefined") {
      const storedProjectId =
        window.localStorage.getItem(LAST_SPAWN_PROJECT_STORAGE_KEY)?.trim() ?? "";
      if (storedProjectId && isValidSpawnProject(storedProjectId)) {
        return storedProjectId;
      }
    }

    return configuredProjectOptions[0]?.id ?? "";
  };

  const resetSpawnBranchStatus = useCallback(() => {
    spawnBranchStatusRef.current = null;
    setSpawnBranchStatus(null);
  }, []);

  const applySpawnDraft = (nextProjectId: string, draft: SpawnDraft | null) => {
    const trackerUrl = draft?.trackerUrl ?? null;
    const agent = draft?.agent ?? "claude";
    spawnPreviewAccountGenerationRef.current++;
    const takeSessionId = trackerUrl ? (draft?.takeSessionId ?? null) : null;
    spawnTakeSessionIdRef.current = takeSessionId;
    setSpawnTakeSessionId(takeSessionId);
    setSpawnTakeReceiptDismissed(false);
    setSpawnDraftRestored(
      Boolean(
        draft &&
        (draft.prompt ||
          draft.trackerUrl ||
          draft.branchIsExplicit ||
          draft.planMode ||
          draft.selfDestruct ||
          draft.selfDestructConditions ||
          draft.steps.length ||
          draft.workspaceModeConfirmedFor ||
          draft.defaultBranch ||
          draft.sessionMode ||
          (draft.model && !draft.automaticModelProjectId) ||
          draft.reasoningIntent?.kind === "explicit"),
      ),
    );
    setSpawnRestoredTake(Boolean(draft && trackerUrl));
    setSpawnProjectId(nextProjectId);
    setSpawnPrompt(draft?.prompt ?? "");
    setSpawnAgent(agent);
    setSpawnAuthChoice(null);
    const draftModel = draft?.automaticModelProjectId ? null : (draft?.model ?? null);
    setSpawnModel(draftModel);
    setSpawnModelExplicit(draftModel !== null);
    if (
      !spawnOpen ||
      nextProjectId !== spawnProjectId ||
      agent !== spawnAgent ||
      draftModel !== spawnModel
    ) {
      updateSpawnModelResolution(false, null);
    }
    setDismissedSpawnModelError(null);
    setDismissedSpawnDefaultsError(null);
    setSpawnReasoningIntent(draft?.reasoningIntent ?? initialReasoningIntent(false));
    setSpawnSessionMode(draft?.sessionMode ?? null);
    setSpawnBranch(agent === "claude" && !draft?.branchIsExplicit ? "" : (draft?.branch ?? ""));
    spawnBranchExplicitRef.current = draft?.branchIsExplicit ?? false;
    setSpawnPlanMode(draft?.planMode ?? false);
    setSpawnSelfDestruct(draft?.selfDestruct ?? false);
    setSpawnSelfDestructConditions(draft?.selfDestructConditions ?? "");
    setSpawnSteps(draft?.steps.map((value, index) => ({ id: -(index + 1), value })) ?? []);
    setSpawnWorkspaceChoice(
      draft?.workspaceModeConfirmedFor
        ? { projectId: draft.workspaceModeConfirmedFor, mode: draft.workspaceMode }
        : null,
    );
    setSpawnDefaultBranch(draft?.defaultBranch ?? "");
    setSpawnTrackerUrl(trackerUrl);
    setSpawnTrackerLabel(draft?.trackerLabel);
    const restoresPreflight = draft?.preflightBatchProjectId === nextProjectId;
    const restoredBatchId = restoresPreflight ? (draft.preflightBatchId ?? null) : null;
    if (
      !draft ||
      spawnPreflightOwnerRef.current.project !== nextProjectId ||
      restoredBatchId !== spawnPreflightBatchIdRef.current
    ) {
      spawnPreflightOwnerRef.current = { project: nextProjectId, queue: Promise.resolve() };
    }
    spawnPreflightBatchIdRef.current = restoredBatchId;
    setSpawnPreflightBatchId(restoredBatchId);
    setSpawnPreflightUsage(null);
    setSpawnPreflightStatus("idle");
    resetSpawnBranchStatus();
    resetSpawnAttachments();
    setSpawnQuotaError(null);
  };

  useEffect(() => {
    if (spawnPinnedProjectId) {
      if (spawnProjectId !== spawnPinnedProjectId) {
        setSpawnProjectId(spawnPinnedProjectId);
      }
      return;
    }

    if (
      spawnTrackerUrl ||
      !projectsKnown ||
      (spawnProjectId && isValidSpawnProject(spawnProjectId))
    ) {
      return;
    }

    const nextProjectId = resolvePreferredSpawnProjectId();
    if (nextProjectId !== spawnProjectId) {
      setSpawnProjectId(nextProjectId);
      resetSpawnPreflightBatch(nextProjectId);
      if (spawnProjectId && !spawnModelExplicit) setSpawnModel(null);
    }
  }, [
    projectsKnown,
    projectId,
    spawnProjectId,
    spawnPinnedProjectId,
    spawnModelExplicit,
    configuredProjectOptions,
    spawnTrackerUrl,
  ]);

  useLayoutEffect(() => {
    if (spawnTakeNeedsProject || (!spawnOpen && spawnTrackerUrl)) {
      // A late preview cannot change a guarded draft while its scope is unresolved or closed.
      spawnPreflightOwnerRef.current = { project: spawnProjectId, queue: Promise.resolve() };
    }
  }, [spawnTakeNeedsProject, spawnProjectId, spawnOpen, spawnTrackerUrl]);

  const resetSpawnPreflightBatch = (projectId: string) => {
    spawnPreflightOwnerRef.current = { project: projectId, queue: Promise.resolve() };
    spawnPreflightBatchIdRef.current = null;
    setSpawnPreflightBatchId(null);
    setSpawnPreflightUsage(null);
    setSpawnPreflightStatus("idle");
  };

  function changeSpawnPrompt(next: string) {
    if (!spawningRef.current) setSpawnPrompt(next);
  }

  function invalidateSpawnAccountPreview() {
    spawnPreviewAccountGenerationRef.current++;
    if (!spawnBranchExplicitRef.current) setSpawnBranch("");
    setSpawnPreflightStatus("idle");
  }

  function clearSpawnPrompt() {
    if (spawningRef.current) return;
    setSpawnPrompt("");
  }

  function clearRestoredSpawnDraft() {
    if (spawningRef.current) return;
    const project =
      spawnPinnedProjectId ??
      (isValidSpawnProject(spawnProjectId) ? spawnProjectId : resolvePreferredSpawnProjectId());
    applySpawnDraft(project, null);
    clearSpawnDraft();
  }

  function clearSpawnQuotaRefusal() {
    if (spawnError === spawnQuotaError) setSpawnError(null);
    setSpawnQuotaError(null);
  }

  function clearRestoredTake() {
    if (spawningRef.current) return;
    setSpawnPrompt("");
    setSpawnTrackerUrl(null);
    setSpawnTrackerLabel(undefined);
    setSpawnRestoredTake(false);
    setSpawnDraftRestored(false);
    setSpawnTakeSessionId(null);
    setSpawnTakeReceiptDismissed(false);
    spawnTakeSessionIdRef.current = null;
    resetSpawnPreflightBatch(spawnProjectId);
    setSpawnError(null);
  }

  // Keep a committed Take attached to its receipt until the draft is detached.
  const handleSpawnBatchConflict = (project: string, status: number, failure: unknown) => {
    const conflict = status === 409 ? readSpawnBatchConflict(failure) : null;
    if (!conflict) return null;
    if (spawnTrackerUrl && conflict.code === "spawn_committed") {
      spawnTakeSessionIdRef.current = conflict.sessionId;
      setSpawnTakeSessionId(conflict.sessionId);
      setSpawnTakeReceiptDismissed(false);
      setSpawnError(null);
      writeSpawnDraft({ ...spawnDraftRef.current, takeSessionId: conflict.sessionId });
      return `Session ${conflict.sessionId} was already created from this Take.`;
    }
    if (conflict.code !== "spawn_in_progress") resetSpawnPreflightBatch(project);
    return responseErrorMessage(failure, "This spawn submission already has a session.");
  };

  const persistSpawnPreflightBatch = (project: string, id: string) => {
    spawnPreflightBatchIdRef.current = id;
    setSpawnPreflightBatchId(id);
    writeSpawnDraft({
      ...spawnDraftRef.current,
      preflightBatchId: id,
      preflightBatchProjectId: project,
    });
  };

  const syncSpawnProject = (nextProjectId: string) => {
    const normalizedProjectId = nextProjectId.trim();
    if (spawnTakeProjectBound && normalizedProjectId !== spawnProjectId) return;
    setSpawnPinnedProjectId(null);
    setSpawnProjectId(normalizedProjectId);
    if (normalizedProjectId !== spawnProjectId) {
      resetSpawnPreflightBatch(normalizedProjectId);
      setSpawnDefaultBranch("");
      setSpawnError(null);
      setSpawnQuotaError(null);
      if (!spawnModelExplicit) setSpawnModel(null);
    }
    if (typeof window === "undefined") return;
    if (normalizedProjectId) {
      window.localStorage.setItem(LAST_SPAWN_PROJECT_STORAGE_KEY, normalizedProjectId);
      return;
    }
    window.localStorage.removeItem(LAST_SPAWN_PROJECT_STORAGE_KEY);
  };

  // Fetched once here and passed down into ModelSelect (mode.model.spawnDefaults)
  // instead of letting it fetch its own copy — one request per project+agent,
  // and the workspace-mode default below and the model rung 3 default both
  // read the same settle. projectId is empty while the owning modal is
  // closed, so no request fires until it is actually open.
  const spawnDefaults = useResolvedSpawnDefaults(spawnOpen ? spawnTargetProjectId : "", spawnAgent);
  const [dismissedSpawnDefaultsError, setDismissedSpawnDefaultsError] = useState<
    typeof spawnDefaults | null
  >(null);
  const spawnWorkspaceMode =
    spawnWorkspaceChoice?.projectId === spawnProjectId
      ? spawnWorkspaceChoice.mode
      : spawnDefaults.worktree === false
        ? "shared"
        : "worktree";
  const confirmSpawnWorkspaceMode = (mode: WorkspaceMode) => {
    if (!spawningRef.current) setSpawnWorkspaceChoice({ projectId: spawnProjectId, mode });
  };
  // While still on the auto-derived workspace mode, an in-flight or failed
  // spawn-defaults request means the true project default is unknown; block
  // submit rather than silently spawning against the "worktree" fallback
  // state. A manual pick (auto false) always overrides this.
  const spawnWorkspaceModeUnresolved =
    spawnWorkspaceModeAuto && (spawnDefaults.loading || spawnDefaults.error !== null);

  const spawnDraft = useMemo<SpawnDraft>(() => {
    return {
      prompt: spawnPrompt,
      agent: spawnAgent,
      model: spawnModelExplicit ? spawnModel : null,
      reasoningIntent:
        spawnReasoningIntent.kind === "explicit" ? spawnReasoningIntent : { kind: "default-new" },
      branch: spawnBranch,
      branchIsExplicit: spawnBranchExplicitRef.current,
      workspaceMode: spawnWorkspaceChoice?.mode ?? spawnWorkspaceMode,
      workspaceModeConfirmedFor: spawnWorkspaceChoice?.projectId ?? null,
      defaultBranch: spawnDefaultBranch,
      planMode: spawnPlanMode,
      selfDestruct: spawnSelfDestruct,
      selfDestructConditions: spawnSelfDestructConditions,
      steps: spawnSteps.map((step) => step.value),
      trackerUrl: spawnTrackerUrl,
      ...(spawnTrackerLabel ? { trackerLabel: spawnTrackerLabel } : {}),
      trackerProjectId: spawnTrackerUrl && spawnProjectId ? spawnProjectId : null,
      ...(spawnTakeSessionId ? { takeSessionId: spawnTakeSessionId } : {}),
      sessionMode: spawnSessionMode,
      preflightBatchId: spawnPreflightBatchId,
      preflightBatchProjectId: spawnPreflightBatchId ? spawnProjectId : null,
    };
  }, [
    spawnAgent,
    spawnBranch,
    spawnDefaultBranch,
    spawnModel,
    spawnModelExplicit,
    spawnReasoningIntent,
    spawnPlanMode,
    spawnPrompt,
    spawnSelfDestruct,
    spawnSelfDestructConditions,
    spawnSessionMode,
    spawnSteps,
    spawnTrackerUrl,
    spawnTrackerLabel,
    spawnWorkspaceMode,
    spawnWorkspaceChoice,
    spawnTakeSessionId,
    spawnPreflightBatchId,
    spawnProjectId,
  ]);
  const spawnDraftRef = useRef(spawnDraft);
  spawnDraftRef.current = spawnDraft;

  useEffect(() => {
    if (!spawnOpen) return;
    const timer = setTimeout(() => writeSpawnDraft(spawnDraft), SPAWN_DRAFT_SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [spawnDraft, spawnOpen]);

  const closeSpawnModal = useCallback(() => {
    if (spawningRef.current) return;
    writeSpawnDraft(spawnDraftRef.current);
    resetSpawnAttachments();
    resetSpawnBranchStatus();
    setSpawnOpen(false);
  }, [resetSpawnAttachments, resetSpawnBranchStatus]);

  const syncProjectFilter = (nextProjectId: string) => {
    setProjectId(nextProjectId);
    if (!spawnOpen && !spawnTrackerUrl && nextProjectId) {
      setSpawnProjectId(nextProjectId);
    }
    if (typeof window === "undefined") return;

    const params = new URLSearchParams(window.location.search);
    if (nextProjectId) {
      params.set("project", nextProjectId);
    } else {
      params.delete("project");
    }
    params.delete("terminal");

    const query = params.toString();
    window.history.replaceState(null, "", query ? `?${query}` : window.location.pathname);
    setLocationSearch(window.location.search);
  };

  const syncTerminalFilter = (terminalSessionId: string | null) => {
    if (typeof window === "undefined") return;
    const query = withTerminalQuery(window.location.search, terminalSessionId);
    window.history.pushState(
      null,
      "",
      `${window.location.pathname}${query}${window.location.hash}`,
    );
    setLocationSearch(window.location.search);
  };

  const markSessionOpened = useCallback(
    async (sessionId: string) => {
      const read = lifecycleRef.current.beginRead();
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/opened`, {
        method: "POST",
        cache: "no-store",
      });
      if (!response.ok) throw new Error(`opened ${response.status}`);
      const openedSession = (await response.json()) as SpurSessionView;
      const accepted = lifecycleRef.current.acceptUpdate(openedSession, read);
      if (!accepted) return;
      queryClient.setQueryData<DashboardSessionsSnapshot>(sessionsQueryKey, (current) => {
        if (!current) return current;
        return {
          ...current,
          sessions: current.sessions.map((session) =>
            session.id === accepted.id ? accepted : session,
          ),
        };
      });
    },
    [queryClient, sessionsQueryKey],
  );

  const nextSpawnStepId = useRef(0);
  const addStep = () => {
    const id = ++nextSpawnStepId.current;
    setSpawnSteps((prev) => [...prev, { id, value: "" }]);
  };
  const removeStep = (id: number) => {
    setSpawnSteps((prev) => prev.filter((s) => s.id !== id));
  };
  const updateStep = (id: number, value: string) => {
    setSpawnSteps((prev) => prev.map((s) => (s.id === id ? { ...s, value } : s)));
  };

  const spawnPreviewAccountId =
    spawnAgent === "claude" && spawnAuthChoice !== HOST_AUTH_CHOICE ? spawnAuthChoice : undefined;

  useEffect(() => {
    const project = spawnTargetProjectId;
    const prompt = spawnPrompt.trim();
    if (!spawnOpen || !project || !prompt || spawnTakeSessionId) {
      setSpawnPreflightStatus("idle");
      return;
    }
    // Same gate as submit: while still on the auto-derived workspace mode,
    // an in-flight or failed spawn-defaults request means spawnWorkspaceMode
    // is still the hardcoded "worktree" fallback, not the project's real
    // default. Firing preflight against it would compute a branch suggestion
    // for the wrong mode. Re-runs (and re-debounces) once the defaults settle.
    if (spawnWorkspaceModeUnresolved) {
      setSpawnPreflightStatus("idle");
      return;
    }

    setSpawnPreflightStatus("pending");
    const generation = spawnPreviewAccountGenerationRef.current;
    let cancelled = false;
    const timer = setTimeout(() => {
      const owner = spawnPreflightOwnerRef.current;
      const isCurrent = () =>
        !cancelled &&
        owner === spawnPreflightOwnerRef.current &&
        generation === spawnPreviewAccountGenerationRef.current;
      const canRequestPreview = () => {
        if (!isCurrent()) return false;
        if (!spawningRef.current) return true;
        spawnPreviewDeferredRef.current = true;
        setSpawnPreflightStatus("idle");
        return false;
      };
      owner.queue = owner.queue.then(async () => {
        if (!canRequestPreview()) return;
        try {
          let batchId = spawnPreflightBatchIdRef.current;
          if (!batchId) {
            const allocated = await allocatePreflightBatch(project);
            if (owner !== spawnPreflightOwnerRef.current) return;
            batchId = allocated;
            persistSpawnPreflightBatch(project, batchId);
          }
          if (!canRequestPreview()) return;
          const overrides = buildSpawnOverrides(spawnWorkspaceMode, spawnDefaultBranch);
          const payload: Record<string, unknown> = {
            projectId: project,
            prompt,
            agent: spawnAgent,
            ...(spawnPreviewAccountId !== undefined
              ? { authAccountId: spawnPreviewAccountId }
              : {}),
            overrides,
            preflightBatchId: batchId,
          };

          await fetch("/api/preflight", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          })
            .then(async (response) => ({
              ok: response.ok,
              status: response.status,
              result: (await response.json().catch(() => null)) as {
                branch?: string | null;
                error?: string;
                preflightBatchId?: string;
                preflightTokenUsageView?: SpurPreflightTokenUsageView;
              } | null,
            }))
            .then(({ ok, status, result }) => {
              if (
                owner !== spawnPreflightOwnerRef.current ||
                batchId !== spawnPreflightBatchIdRef.current
              )
                return;
              if (!result) {
                if (isCurrent()) setSpawnPreflightStatus("error");
                return;
              }
              // An in-flight submit owns the batch: its own 409 rotates it and
              // shows the error, so rotating here would spawn a duplicate.
              if (spawningRef.current && status === 409 && readSpawnBatchConflict(result)) {
                if (isCurrent()) setSpawnPreflightStatus("idle");
                return;
              }
              const conflictMessage = isCurrent()
                ? handleSpawnBatchConflict(project, status, result)
                : null;
              if (conflictMessage) {
                if (!spawnTakeSessionIdRef.current) setSpawnError(conflictMessage);
                if (spawnTrackerUrl)
                  void queryClient.invalidateQueries({ queryKey: [...BACKLOG_QUERY_KEY, project] });
                setSpawnPreflightStatus("idle");
                return;
              }
              const batchChanged =
                result.preflightBatchId !== undefined &&
                result.preflightBatchId !== spawnPreflightBatchIdRef.current;
              if (result.preflightBatchId)
                persistSpawnPreflightBatch(project, result.preflightBatchId);
              const usage = result.preflightTokenUsageView;
              if (batchChanged) {
                setSpawnPreflightUsage(usage ?? null);
              } else if (usage) {
                setSpawnPreflightUsage((current) =>
                  current && current.attemptCount > usage.attemptCount ? current : usage,
                );
              }
              if (!isCurrent()) return;
              setSpawnPreflightStatus(ok && !result.error ? "idle" : "error");
              if (ok && !result.error && result.branch && !spawnBranchExplicitRef.current)
                setSpawnBranch(result.branch);
            });
        } catch {
          if (isCurrent()) setSpawnPreflightStatus("error");
        }
      });
    }, 500);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    spawnTargetProjectId,
    spawnPrompt,
    spawnAgent,
    spawnPreviewAccountId,
    spawnPreviewResume,
    spawnWorkspaceMode,
    spawnDefaultBranch,
    spawnWorkspaceModeUnresolved,
    spawnTrackerUrl,
    spawnTakeSessionId,
    spawnOpen,
  ]);

  const normalizedBranchPreview = useMemo(() => normalizeBranchName(spawnBranch), [spawnBranch]);

  useEffect(() => {
    resetSpawnBranchStatus();
    const project = spawnTargetProjectId;
    if (!spawnOpen || !project || !normalizedBranchPreview) {
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetch(
        `/api/projects/${encodeURIComponent(project)}/branches/exists?name=${encodeURIComponent(normalizedBranchPreview)}`,
        { signal: controller.signal },
      )
        .then((r) => (r.ok ? r.json() : null))
        .then((result: BranchExistsResponse | null) => {
          if (!result || controller.signal.aborted) return;
          const response = { projectId: project, branch: normalizedBranchPreview, status: result };
          spawnBranchStatusRef.current = response;
          setSpawnBranchStatus(response);
        })
        .catch(() => {});
    }, 300);

    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [spawnOpen, spawnTargetProjectId, normalizedBranchPreview, resetSpawnBranchStatus]);

  const currentBranchStatus = (check: typeof spawnBranchStatus) =>
    check?.projectId === spawnTargetProjectId && check.branch === normalizedBranchPreview
      ? check.status
      : null;
  const hasBranchConflict = (status: BranchExistsResponse | null) =>
    spawnWorkspaceMode === "worktree" && Boolean(status?.checkedOutAt);
  const branchExists = currentBranchStatus(spawnBranchStatus);
  const spawnBranchConflict = hasBranchConflict(branchExists);
  // Git can report a canonical checkout path when the configured project path is a symlink.
  const branchCheckoutPath = branchExists?.checkedOutAt?.replace(/\/+$/, "");
  const spawnProjectPath = selectedSpawnProject?.path.replace(/\/+$/, "");
  const showSharedCheckoutAdvisory =
    spawnWorkspaceMode === "shared" &&
    branchCheckoutPath !== undefined &&
    spawnProjectPath !== branchCheckoutPath &&
    !spawnProjectPath?.startsWith(`${branchCheckoutPath}/`);
  const spawnBlocked =
    !spawnTargetProjectId ||
    !spawnModelResolved ||
    spawnModelHistoryPending ||
    spawnWorkspaceModeUnresolved ||
    spawnBranchConflict ||
    Boolean(spawnTakeSessionId);
  let spawnBanner: SpawnModalProps["error"];
  if (spawnTakeSessionId && !spawnTakeReceiptDismissed) {
    spawnBanner = {
      message: `Session ${spawnTakeSessionId} was already created from this Take.`,
      detail: (
        <>
          <a
            className={`underline ${FOCUS_RING_CLASS}`}
            href={buildSessionPath(spawnTakeSessionId, spawnProjectId)}
          >
            Open session
          </a>
          {" · Leave the Take to start separate work."}
        </>
      ),
      onDismiss: () => setSpawnTakeReceiptDismissed(true),
    };
  } else if (spawnError) {
    spawnBanner = {
      message: spawnError,
      onDismiss: () => setSpawnError(null),
      ...(spawnError === spawnQuotaError
        ? {
            action: {
              label: "Spawn anyway",
              onClick: () => void handleSpawn(true),
              busy: spawnForcing,
              disabled: spawnBlocked || spawnFiles.reading,
            },
          }
        : {}),
    };
  } else if (
    spawnWorkspaceModeAuto &&
    spawnDefaults.error &&
    dismissedSpawnDefaultsError !== spawnDefaults
  ) {
    spawnBanner = {
      message: `Couldn't resolve this project's workspace default: ${spawnDefaults.error}`,
      onDismiss: () => setDismissedSpawnDefaultsError(spawnDefaults),
      detail: (
        <span className="flex flex-wrap gap-2">
          <button
            className={SECONDARY_BUTTON_CLASS}
            onClick={() => confirmSpawnWorkspaceMode("worktree")}
            type="button"
          >
            Use worktree
          </button>
          <button
            className={SECONDARY_BUTTON_CLASS}
            onClick={() => confirmSpawnWorkspaceMode("shared")}
            type="button"
          >
            Use shared
          </button>
        </span>
      ),
    };
  } else if (spawnModelError && spawnModelError !== dismissedSpawnModelError) {
    spawnBanner = {
      message: `Couldn't load the model catalog: ${spawnModelError}`,
      onDismiss: () => setDismissedSpawnModelError(spawnModelError),
    };
  }

  const handleSpawn = async (forceQuota = false) => {
    const nextProjectId = spawnTargetProjectId;
    const nextPrompt = spawnPrompt.trim();
    if (
      spawnBlocked ||
      spawnTakeSessionIdRef.current ||
      spawningRef.current ||
      !spawnModelResolvedRef.current ||
      voice.hasRetainedTake ||
      spawnFiles.isReading() ||
      hasBranchConflict(currentBranchStatus(spawnBranchStatusRef.current)) ||
      (forceQuota && (!spawnError || spawnError !== spawnQuotaError))
    )
      return;

    spawningRef.current = true;
    setSpawning(true);
    setSpawnForcing(forceQuota);
    // A forced retry keeps the refusal row visible while it runs.
    if (!forceQuota) setSpawnError(null);
    const backlogKey = [...BACKLOG_QUERY_KEY, nextProjectId];
    try {
      const owner = spawnPreflightOwnerRef.current;
      await owner.queue;
      if (owner !== spawnPreflightOwnerRef.current) return;
      if (!spawnPreflightBatchIdRef.current) {
        const batchId = await allocatePreflightBatch(nextProjectId);
        if (owner !== spawnPreflightOwnerRef.current) return;
        persistSpawnPreflightBatch(nextProjectId, batchId);
      }
      if (hasBranchConflict(currentBranchStatus(spawnBranchStatusRef.current))) return;
      const payload = buildSpawnSessionPayload({
        projectId: nextProjectId,
        prompt: nextPrompt,
        agent: spawnAgent,
        model: spawnModel,
        reasoningIntent: spawnReasoningIntent,
        mode: effectiveSessionMode,
        attachments: spawnFiles.getAttachments(),
        branch: spawnBranch,
        planMode: spawnPlanMode,
        selfDestruct: spawnSelfDestruct,
        selfDestructConditions: spawnSelfDestructConditions,
        steps: spawnSteps,
        trackerUrl: spawnTrackerUrl,
        workspaceMode: spawnWorkspaceMode,
        defaultBranch: spawnDefaultBranch,
        preflightBatchId: spawnPreflightBatchIdRef.current,
        authChoice: spawnAuthChoice,
      });

      const read = lifecycleRef.current.beginRead();
      const response = await fetch("/api/spawn", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...payload,
          ...(spawnTrackerUrl ? { backlogUrl: spawnTrackerUrl } : {}),
          ...(forceQuota ? { forceQuota: true } : {}),
        }),
      });
      if (!response.ok) {
        const failure = await readResponsePayload(response);
        const conflictMessage = handleSpawnBatchConflict(nextProjectId, response.status, failure);
        if (spawnTrackerUrl && response.status === 409)
          void queryClient.invalidateQueries({ queryKey: backlogKey });
        const message =
          conflictMessage ?? responseErrorMessage(failure, "Failed to spawn Spur session");
        setSpawnQuotaError(
          !forceQuota && isQuotaBlockedPayload(failure) && failure.code === "account_cooldown"
            ? message
            : null,
        );
        if (spawnTakeSessionIdRef.current) return;
        throw new Error(message);
      }
      spawnHistory.saveEntry(nextPrompt);
      const session = (await response.json()) as SpurSessionView;
      const lifecycle = lifecycleRef.current;
      const bootstrap = lifecycle.instanceId === null;
      const cacheKey = bootstrap ? activeSessionsKey.current : sessionsQueryKey;
      // The first list may predate the acknowledged spawn. Replace that read
      // before establishing the daemon instance from the mutation receipt.
      if (bootstrap) await queryClient.cancelQueries({ queryKey: cacheKey, exact: true });
      const accepted =
        lifecycle.instanceId === null
          ? lifecycle.accept(session.lifecycle?.instanceId ?? "", [session], read)?.[0]
          : lifecycle.acceptUpdate(session, read);
      clearSpawnDraft();
      if (accepted)
        queryClient.setQueryData<DashboardSessionsSnapshot>(cacheKey, (current) => {
          const currentSessions = (current?.sessions ?? []).filter(
            (existingSession) => existingSession.id !== accepted.id,
          );
          return {
            ...(current ?? {}),
            lifecycleInstanceId: current?.lifecycleInstanceId ?? accepted.lifecycle.instanceId,
            sessions: [accepted, ...currentSessions],
            projects: current?.projects ?? [],
          };
        });
      if (bootstrap || !accepted)
        void queryClient.invalidateQueries({ queryKey: cacheKey, exact: true });
      if (spawnTrackerUrl) {
        await queryClient.cancelQueries({ queryKey: backlogKey });
        queryClient.setQueriesData<AvailableBacklogItem[]>({ queryKey: backlogKey }, (current) =>
          current?.filter((item) => item.url !== spawnTrackerUrl),
        );
      }
      void queryClient.invalidateQueries({ queryKey: backlogKey });
      setSpawnPrompt("");
      setSpawnModel(null);
      setSpawnModelExplicit(false);
      setSpawnReasoningIntent(initialReasoningIntent(false));
      setSpawnSessionMode(null);
      setSpawnBranch("");
      resetSpawnPreflightBatch(nextProjectId);
      spawnBranchExplicitRef.current = false;
      setSpawnPlanMode(false);
      setSpawnSelfDestruct(false);
      setSpawnSelfDestructConditions("");
      setSpawnSteps([]);
      setSpawnWorkspaceChoice(null);
      setSpawnDefaultBranch("");
      resetSpawnAttachments();
      setSpawnPinnedProjectId(null);
      setSpawnTrackerUrl(null);
      setSpawnTrackerLabel(undefined);
      setSpawnOpen(false);
      syncSpawnProject(nextProjectId);
    } catch (spawnError) {
      setSpawnError(errorMessage(spawnError, "Failed to spawn Spur session"));
    } finally {
      spawningRef.current = false;
      setSpawning(false);
      if (spawnPreviewDeferredRef.current) {
        spawnPreviewDeferredRef.current = false;
        setSpawnPreviewResume((current) => current + 1);
      }
      setSpawnForcing(false);
    }
  };

  const openTerminal = (session: DashboardSession) => {
    syncTerminalFilter(session.id);
  };

  const openNewProjectModal = () => {
    setNewProjectDisplayName("");
    setNewProjectPrefix("");
    setNewProjectPath("");
    setNewProjectError(null);
    setNewProjectMissingPath(null);
    setNewProjectOpen(true);
  };

  const openEditProjectModal = (project: ProjectInfo) => {
    setEditingProject(project);
    setEditProjectDisplayName(project.name);
    setEditProjectPrefix(project.prefix);
    setEditProjectPath(project.path);
    setEditProjectError(null);
  };

  const closeEditProjectModal = () => {
    if (editProjectSubmitting || editProjectDeleting) return;
    setEditingProject(null);
    setEditProjectError(null);
  };

  const submitNewProject = async (createMissing: boolean) => {
    const displayName = newProjectDisplayName.trim();
    const prefix = newProjectPrefix.trim();
    const path = newProjectPath.trim();
    if (!displayName) {
      setNewProjectError("Display name is required");
      return;
    }
    if (!prefix) {
      setNewProjectError("Prefix is required");
      return;
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(prefix)) {
      setNewProjectError("Prefix must contain only letters, digits, underscores, or hyphens");
      return;
    }
    setNewProjectSubmitting(true);
    setNewProjectError(null);
    if (createMissing) setNewProjectMissingPath(null);
    try {
      const body: CreateProjectRequest = { displayName, prefix };
      if (path) body.path = path;
      if (createMissing) body.createMissing = true;
      const response = await fetch("/api/projects", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => null)) as { error?: string } | null;
        const message = payload?.error ?? `Failed to create project (${response.status})`;
        const missingPrefix = "path does not exist: ";
        if (!createMissing && message.startsWith(missingPrefix)) {
          setNewProjectMissingPath(message.slice(missingPrefix.length));
          return;
        }
        throw new Error(message);
      }
      const created = (await response.json()) as CreateProjectResponse;
      queryClient.setQueryData(PROJECTS_QUERY_KEY, created.projects);
      const spawnResponse = await fetch("/api/spawn", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId: created.id, prompt: "", bootstrap: true }),
      });
      if (!spawnResponse.ok) {
        const payload = (await spawnResponse.json().catch(() => null)) as { error?: string } | null;
        throw new Error(
          payload?.error ??
            `Project created but bootstrap session failed (${spawnResponse.status})`,
        );
      }
      const session = (await spawnResponse.json()) as SpurSessionView;
      setNewProjectOpen(false);
      setNewProjectMissingPath(null);
      await queryClient.invalidateQueries({ queryKey: sessionsQueryKey });
      syncTerminalFilter(session.id);
    } catch (createError) {
      setNewProjectError(errorMessage(createError, "Failed to create Spur project"));
    } finally {
      setNewProjectSubmitting(false);
    }
  };

  const handleCreateProject = async () => {
    if (newProjectSubmitting) return;
    await submitNewProject(false);
  };

  const handleCreateFolderAndContinue = async () => {
    if (newProjectSubmitting) return;
    await submitNewProject(true);
  };

  const handleUpdateProject = async () => {
    if (!editingProject || editProjectSubmitting || editProjectDeleting) return;
    const displayName = editProjectDisplayName.trim();
    const prefix = editProjectPrefix.trim();
    const path = editProjectPath.trim();
    if (!displayName) {
      setEditProjectError("Display name is required");
      return;
    }
    if (!prefix) {
      setEditProjectError("Prefix is required");
      return;
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(prefix)) {
      setEditProjectError("Prefix must contain only letters, digits, underscores, or hyphens");
      return;
    }
    if (!path) {
      setEditProjectError("Path is required");
      return;
    }

    setEditProjectSubmitting(true);
    setEditProjectError(null);
    try {
      const body: UpdateProjectRequest = { displayName, prefix, path };
      const response = await fetch(`/api/projects/${encodeURIComponent(editingProject.id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(payload?.error ?? `Failed to update project (${response.status})`);
      }
      const updated = (await response.json()) as UpdateProjectResponse;
      queryClient.setQueryData(PROJECTS_QUERY_KEY, updated.projects);
      setEditingProject(null);
      setProjectActionError(null);
    } catch (updateError) {
      setEditProjectError(
        updateError instanceof Error ? updateError.message : "Failed to update Spur project",
      );
    } finally {
      setEditProjectSubmitting(false);
    }
  };

  const handleDeleteProject = async (project: ProjectInfo): Promise<boolean> => {
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(project.id)}`, {
        method: "DELETE",
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(payload?.error ?? `Failed to delete project (${response.status})`);
      }
      setProjectActionError(null);
      if (editingProject?.id === project.id) {
        setEditingProject(null);
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: PROJECTS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: sessionsQueryKey }),
      ]);
      return true;
    } catch (deleteError) {
      const message =
        deleteError instanceof Error ? deleteError.message : "Failed to delete Spur project";
      setProjectActionError(message);
      if (editingProject?.id === project.id) {
        setEditProjectError(message);
      }
      return false;
    }
  };

  const handleDeleteEditingProject = async () => {
    if (!editingProject || editProjectDeleting) return;
    setEditProjectDeleting(true);
    await handleDeleteProject(editingProject);
    setEditProjectDeleting(false);
  };

  const tagsContextValue = useMemo<TagsContextValue>(
    () => ({
      catalog: tagCatalog,
      isPending: tags.isPending,
      isToggleBlocked: tags.isToggleBlocked,
      applyTags: (session, intent) => {
        void tags.apply(session, intent);
      },
    }),
    [tagCatalog, tags, tagVersion],
  );

  const reserveTransitions = (sessions: readonly SpurSessionView[], action: SessionTransition) => {
    const owner = lifecycleRef.current.reserve(sessions, action);
    publishTransitions();
    return owner;
  };

  const reconcileAttempt = async (owner: LifecycleIntent) => {
    if (!lifecycleRef.current.isCurrent(owner)) return;
    const key = activeSessionsKey.current;
    const project = String(key[1] ?? "");
    const history = key[2] === true;
    const search = String(key[3] ?? "");
    await queryClient.cancelQueries({ queryKey: key });
    const read = lifecycleRef.current.beginRead();
    try {
      const signal = AbortSignal.timeout(15_000);
      const result = await readDashboardSessions(project, search, "active", signal, {
        failureMessage: "Failed to reconcile Spur session",
      });
      const visibleIds = new Set(result.sessions.map((row) => row.id));
      const missing = await Promise.all(
        [...owner.revisions.keys()]
          .filter((id) => !visibleIds.has(id))
          .map(async (id) => {
            const row = await readDashboardSession(id, signal);
            return row?.lifecycle?.instanceId === result.lifecycleInstanceId ? row : null;
          }),
      );
      const rows = [...result.sessions, ...missing.filter((row) => row !== null)];
      const accepted =
        activeSessionsKey.current === key
          ? lifecycleRef.current.accept(result.lifecycleInstanceId ?? "", rows, read)
          : null;
      if (!accepted) {
        for (const row of rows) {
          if (owner.revisions.has(row.id)) lifecycleRef.current.acceptMutation(row, owner, read);
        }
        void queryClient.invalidateQueries({ queryKey: activeSessionsKey.current });
      }
      lifecycleRef.current.releaseUnmatched(owner);
      if (accepted) {
        queryClient.setQueryData<DashboardSessionsSnapshot>(key, (current) => {
          const previousHistory =
            history && current?.lifecycleInstanceId === result.lifecycleInstanceId
              ? current
              : undefined;
          return {
            ...result,
            activeReadSequence: read.sequence,
            completeHistory: previousHistory?.completeHistory,
            sessions: mergeDashboardRows(
              previousHistory?.sessions.filter(isTerminalSession) ?? [],
              accepted.filter(
                (row) => visibleIds.has(row.id) || (history && row.status === "completed"),
              ),
            ),
          };
        });
      }
    } catch (error) {
      if (!lifecycleRef.current.isCurrent(owner)) return;
      lifecycleRef.current.releaseUnmatched(owner);
      showErrorToast(errorMessage(error, "Failed to reconcile Spur session"));
    }
    publishTransitions();
  };

  /** Single-row pause/kill/restore/reopen; complete keeps its desk-scoped handler. */
  const handleSessionTransition = async (
    session: DashboardSession,
    action: Exclude<SessionTransition, "complete">,
    body: Record<string, unknown> = {},
  ): Promise<boolean> => {
    const source = rawSessions.find((candidate) => candidate.id === session.id);
    if (!source) return false;
    const owner = reserveTransitions([source], action);
    if (!owner) return false;
    await queryClient.cancelQueries({ queryKey: sessionsQueryKey });

    try {
      const daemonOperation = action === "restore" || action === "reopen";
      const response = await fetch(`/api/sessions/${encodeURIComponent(session.id)}/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(daemonOperation ? { ...body, operationId: owner.operationId } : body),
      });
      const payload = await readResponsePayload(response);
      if (!lifecycleRef.current.isCurrent(owner)) return false;
      if (!response.ok) {
        if (
          response.status === 503 &&
          typeof payload === "object" &&
          payload !== null &&
          "code" in payload &&
          payload.code === "session_lifecycle_snapshot_changed"
        ) {
          await reconcileAttempt(owner);
          return false;
        }
        if (action === "restore" && isSessionNotRestorablePayload(payload)) {
          await reconcileAttempt(owner);
          if (!lifecycleRef.current.isCurrent(owner)) return false;
          actionDialogs.openRecover(session, payload);
          return false;
        }
        if ((action === "restore" || action === "reopen") && isQuotaBlockedPayload(payload)) {
          await reconcileAttempt(owner);
          if (!lifecycleRef.current.isCurrent(owner)) return false;
          setQuotaOverride({ action, session, body, payload });
          return false;
        }
        if (action === "kill" && isOpenPrActionRequiredPayload(payload)) {
          await reconcileAttempt(owner);
          if (!lifecycleRef.current.isCurrent(owner)) return false;
          setPrCheckUnavailable(null);
          setOpenPrAction({ action, session, payload });
          return false;
        }
        if (action === "kill" && isGithubPrCheckUnavailablePayload(payload)) {
          await reconcileAttempt(owner);
          if (!lifecycleRef.current.isCurrent(owner)) return false;
          setOpenPrAction(null);
          setPrCheckUnavailable({ action, session, payload });
          return false;
        }
        throw new Error(responseErrorMessage(payload, `Failed to ${action} Spur session`));
      }
      if (
        !daemonOperation ||
        typeof payload !== "object" ||
        payload === null ||
        !("id" in payload) ||
        payload.id !== session.id
      ) {
        if (!daemonOperation) lifecycleRef.current.hold(owner);
        await reconcileAttempt(owner);
        return lifecycleRef.current.isCurrent(owner);
      }
      await queryClient.cancelQueries({ queryKey: sessionsQueryKey });
      const accepted = lifecycleRef.current.acceptMutation(payload as SpurSessionView, owner);
      if (accepted) {
        queryClient.setQueryData<DashboardSessionsSnapshot>(
          sessionsQueryKey,
          (current) =>
            current && {
              ...current,
              sessions: [...current.sessions.filter((row) => row.id !== session.id), accepted],
            },
        );
        publishTransitions();
      }
      return accepted !== null;
    } catch (transitionError) {
      await reconcileAttempt(owner);
      if (!lifecycleRef.current.isCurrent(owner)) return false;
      showErrorToast(errorMessage(transitionError, `Failed to ${action} Spur session`));
      throw transitionError;
    } finally {
      if (lifecycleRef.current.isCurrent(owner)) {
        await queryClient.invalidateQueries({ queryKey: ["sessions"] });
      }
    }
  };

  const handleRestoreSession = async (session: DashboardSession) => {
    await handleSessionTransition(session, "restore");
  };

  const handleKillSession = (session: DashboardSession, body: Record<string, unknown> = {}) =>
    handleSessionTransition(session, "kill", { ...body, force: true });

  const actionDialogs = useSessionActionDialogs({
    showShortcutHints: !isMobile,
    resolve: (id) => allSessions.find((candidate) => candidate.id === id) ?? null,
    showErrorToast,
    onCreated: () => void queryClient.invalidateQueries({ queryKey: sessionsQueryKey }),
    onUpdated: (row) => {
      const accepted = lifecycleRef.current.acceptUpdate(row);
      if (!accepted) return;
      queryClient.setQueryData<DashboardSessionsSnapshot>(
        sessionsQueryKey,
        (current) =>
          current && {
            ...current,
            sessions: current.sessions.map((candidate) =>
              candidate.id === accepted.id ? accepted : candidate,
            ),
          },
      );
      publishTransitions();
    },
    onForceKill: (session) => handleKillSession(session),
    pageBusy: false,
    loadFull: true,
  });

  const handleRowAction = async (session: DashboardSession, action: SessionRowAction) => {
    switch (action) {
      case "desk":
        return actionDialogs.openDeskSpawn(session);
      case "handoff":
        return actionDialogs.openHandoff(session);
      case "recover":
        return actionDialogs.openRecover(session);
      case "respawn":
        return actionDialogs.openRespawn(session);
      case "complete":
        return handleCompleteSession(session);
      case "continue":
        return handleSessionTransition(session, "restore", { overrideTokenBudget: true });
      case "restart":
        return handleSessionTransition(session, "restore", { restart: true });
      case "kill":
        if (!window.confirm(killConfirmText(session.id))) return false;
        return handleKillSession(session);
      default:
        return handleSessionTransition(session, action);
    }
  };

  const handleCompleteSession = async (
    session: DashboardSession,
    options?: {
      prAction?: OpenPrAction;
      skipPrCheck?: true;
    },
  ): Promise<boolean> => {
    const prAction = options?.prAction;
    if (data?.nextCursor) {
      showErrorToast(
        incompleteSessionRead
          ? "Session list incomplete. Retry Close when all rows arrive."
          : "Session list is loading. Retry Close when all rows arrive.",
      );
      return false;
    }
    const activeDeskSessions = sameDeskActiveSessions(
      rawSessions.map((row) => toDashboardSession(row, projectNameMap.get(row.project))),
      session,
    );
    if (
      lifecycleRef.current.pending(session.id) ||
      activeDeskSessions.some((candidate) => lifecycleRef.current.pending(candidate.id))
    )
      return false;
    const activeDeskIds = new Set(activeDeskSessions.map((candidate) => candidate.id));
    const owner = reserveTransitions(
      rawSessions.filter((row) => activeDeskIds.has(row.id)),
      "complete",
    );
    if (!owner) return false;
    await queryClient.cancelQueries({ queryKey: sessionsQueryKey });

    try {
      const body = {
        operationId: owner.operationId,
        scope: "desk",
        ...(prAction ? { prAction } : {}),
        ...(options?.skipPrCheck ? { skipPrCheck: true } : {}),
      };
      const response = await fetch(`/api/sessions/${encodeURIComponent(session.id)}/complete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = await readResponsePayload(response);
      if (!lifecycleRef.current.isCurrent(owner)) return false;
      if (!response.ok) {
        if (
          response.status === 503 &&
          typeof payload === "object" &&
          payload !== null &&
          "code" in payload &&
          payload.code === "session_lifecycle_snapshot_changed"
        ) {
          await reconcileAttempt(owner);
          return false;
        }
        if (isOpenPrActionRequiredPayload(payload)) {
          await reconcileAttempt(owner);
          if (!lifecycleRef.current.isCurrent(owner)) return false;
          // Only one dashboard dialog is ever mounted.
          setPrCheckUnavailable(null);
          setOpenPrAction({ action: "complete", session, payload });
          return false;
        }
        if (isGithubPrCheckUnavailablePayload(payload)) {
          await reconcileAttempt(owner);
          if (!lifecycleRef.current.isCurrent(owner)) return false;
          // The two PR dialogs are alternatives for one complete attempt. Leaving
          // the sibling mounted stacks both, and the stale one survives a later
          // success and re-fires /complete on a terminal session.
          setOpenPrAction(null);
          setPrCheckUnavailable({ action: "complete", session, payload });
          return false;
        }
        throw new Error(responseErrorMessage(payload, "Failed to close Spur session"));
      }
      await reconcileAttempt(owner);
      return lifecycleRef.current.isCurrent(owner);
    } catch (completeError) {
      await reconcileAttempt(owner);
      if (!lifecycleRef.current.isCurrent(owner)) return false;
      showErrorToast(errorMessage(completeError, "Failed to close Spur session"));
      throw completeError;
    } finally {
      if (lifecycleRef.current.isCurrent(owner)) {
        await queryClient.invalidateQueries({ queryKey: ["sessions"] });
      }
    }
  };

  const handleOpenPrAction = async (prAction: OpenPrAction) => {
    if (!openPrAction) return;
    const dialog = openPrAction;
    setOpenPrActionBusy(dialog);
    try {
      const pending =
        dialog.action === "kill"
          ? handleKillSession(dialog.session, { prAction })
          : handleCompleteSession(dialog.session, { prAction });
      if (prAction === "leave_open") {
        setOpenPrAction((current) => (current === dialog ? null : current));
        actionDialogs.closeRecover();
      }
      const done = await pending;
      if (done) {
        setOpenPrAction((current) => (current === dialog ? null : current));
      }
    } catch {
      // The lifecycle handler already toasted the error.
    } finally {
      setOpenPrActionBusy((current) => (current === dialog ? null : current));
    }
  };

  const handleQuotaOverride = async () => {
    if (!quotaOverride || quotaOverrideBusy) return;
    const dialog = quotaOverride;
    setQuotaOverrideBusy(true);
    try {
      const done = await handleSessionTransition(dialog.session, dialog.action, {
        ...dialog.body,
        forceQuota: true,
      });
      if (done) setQuotaOverride((current) => (current === dialog ? null : current));
    } finally {
      setQuotaOverrideBusy(false);
    }
  };

  const handlePrCheckUnavailable = async (options: { skipPrCheck?: true }) => {
    if (!prCheckUnavailable) return;
    const dialog = prCheckUnavailable;
    setPrCheckUnavailableBusy(dialog);
    try {
      const done =
        dialog.action === "kill"
          ? await handleKillSession(dialog.session, options)
          : await handleCompleteSession(dialog.session, options);
      if (done) {
        setPrCheckUnavailable((current) => (current === dialog ? null : current));
      }
    } catch {
      // handleCompleteSession already toasted. Keep the dialog open so Skip
      // stays reachable instead of dropping the user back to a bare row.
    } finally {
      setPrCheckUnavailableBusy((current) => (current === dialog ? null : current));
    }
  };

  const openSpawnModal = () => {
    setSpawnPinnedProjectId(null);
    const draft = readSpawnDraft();
    const batchProject = draft?.preflightBatchProjectId ?? "";
    const preferredProject = projectsKnown ? resolvePreferredSpawnProjectId() : batchProject;
    // A Take belongs to its selected project even before the first batch exists.
    const nextProject = draft?.trackerUrl
      ? (draft.trackerProjectId ?? batchProject)
      : preferredProject;
    applySpawnDraft(nextProject, draft);
    setSpawnOpen(true);
  };

  const openShepherdSpawnModal = () => {
    setSpawnPinnedProjectId(SHEPHERD_PROJECT_ID);
    applySpawnDraft(SHEPHERD_PROJECT_ID, null);
    setSpawnOpen(true);
  };

  const openBacklogSpawnModal = (item: AvailableBacklogItem) => {
    if (!canTakeBacklog) return;
    setSpawnPinnedProjectId(null);
    const draft = readSpawnDraft();
    const takeProject = draft?.trackerProjectId ?? draft?.preflightBatchProjectId;
    if (draft?.trackerUrl === item.url && (!takeProject || takeProject === item.projectId)) {
      applySpawnDraft(item.projectId, draft);
    } else {
      applySpawnDraft(item.projectId, null);
      setSpawnPrompt(`Work on ${item.key}: ${item.title}\n\n${item.url}`);
      setSpawnTrackerUrl(item.url);
    }
    setSpawnTrackerLabel(item.key);
    setSpawnOpen(true);
  };

  const listedTerminal = allSessions.find((entry) => entry.id === requestedTerminalSessionId);
  const instanceId = data?.lifecycleInstanceId ?? lifecycleRef.current.instanceId;
  const terminalQueryKey = ["dashboard-terminal", requestedTerminalSessionId, instanceId];
  const terminalRead = useQuery<SpurSessionView | null>({
    queryKey: terminalQueryKey,
    enabled: (query) =>
      !!requestedTerminalSessionId &&
      !!data &&
      (!listedTerminal || (!!listedTerminal.requestNeedsDetail && !!query.state.data)),
    queryFn: async ({ signal }) => {
      const row = await readDashboardSession(requestedTerminalSessionId ?? "", signal);
      if (row && !signal.aborted && row.lifecycle.instanceId === instanceId)
        requestAnswers.observe(row);
      return row;
    },
    refetchInterval: SESSIONS_POLL_INTERVAL_MS,
  });
  const terminalDetail =
    terminalRead.data && terminalRead.data.lifecycle.instanceId === instanceId
      ? toDashboardSession(
          requestAnswers.project(terminalRead.data),
          projectNameMap.get(terminalRead.data.project),
        )
      : null;
  const terminalCandidate =
    listedTerminal?.requestNeedsDetail &&
    terminalDetail &&
    terminalDetail.lifecycle?.revision === listedTerminal.lifecycle?.revision &&
    terminalDetail.updatedAt >= listedTerminal.updatedAt
      ? terminalDetail
      : (listedTerminal ?? terminalDetail);
  const terminalSession =
    terminalCandidate?.runtimeAlive &&
    !isTerminalSession(terminalCandidate) &&
    terminalCandidate.tmuxSession
      ? terminalCandidate
      : null;
  const terminalKnown = !!terminalCandidate || terminalRead.data === null;

  const [askSession, setAskSession] = useState<DashboardSession | null>(null);
  const [overlayContainer, setOverlayContainer] = useState<HTMLDivElement | null>(null);
  const [requestPending, setRequestPending] = useState(false);
  const askRead = useRef<AbortController | null>(null);
  const terminalKey = JSON.stringify([
    instanceId,
    requestedTerminalSessionId,
    terminalSession?.tmuxSession,
  ]);
  useLayoutEffect(() => {
    setAskSession(null);
    setRequestPending(false);
    return () => {
      askRead.current?.abort();
      askRead.current = null;
    };
  }, [terminalKey]);

  const openRequest = async (session: DashboardSession) => {
    if (askSession || askRead.current) return;
    if (terminalSession && (session !== terminalSession || !canOpenRequest(session))) return;
    if (!session.requestNeedsDetail) {
      setAskSession(session);
      return;
    }
    const controller = new AbortController();
    askRead.current = controller;
    setRequestPending(true);
    const read = lifecycleRef.current.beginRead();
    try {
      const source = await readDashboardSession(
        session.id,
        AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
      );
      if (controller.signal.aborted) return;
      const accepted = source && lifecycleRef.current.acceptUpdate(source, read);
      if (!accepted?.request) throw new Error("Question changed. Refresh before answering.");
      requestAnswers.observe(accepted);
      publishTransitions();
      const detail = toDashboardSession(requestAnswers.project(accepted), session.projectName);
      if (terminalSession) {
        queryClient.setQueryData(terminalQueryKey, accepted);
        if (accepted.request.kind === "consent")
          throw new Error("Review interface consent from the Dashboard session row.");
      }
      if (!canOpenRequest(detail)) throw new Error("Question changed. Refresh before answering.");
      setAskSession(detail);
    } catch (error) {
      if (!controller.signal.aborted)
        showErrorToast(errorMessage(error, "Failed to load the question"));
    } finally {
      if (askRead.current === controller) {
        askRead.current = null;
        setRequestPending(false);
      }
    }
  };
  const liveAsk = terminalSession ?? allSessions.find((entry) => entry.id === askSession?.id);

  useEffect(() => {
    if (!terminalSession) return;
    void markSessionOpened(terminalSession.id).catch(() => {});
  }, [markSessionOpened, terminalSession?.id]);

  useEffect(() => {
    if (
      !terminalKnown ||
      !requestedTerminalSessionId ||
      terminalSession ||
      typeof window === "undefined"
    ) {
      return;
    }

    const query = withTerminalQuery(window.location.search, null);
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${query}${window.location.hash}`,
    );
    setLocationSearch(window.location.search);
  }, [terminalKnown, requestedTerminalSessionId, terminalSession]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const input = searchInputRef.current;
      if (!input) return;
      const exactFindShortcut =
        event.key.toLowerCase() === "f" &&
        !event.altKey &&
        !event.shiftKey &&
        ((event.ctrlKey && !event.metaKey) || (event.metaKey && !event.ctrlKey));
      if (!exactFindShortcut || event.isComposing) return;
      if (
        spawnOpen ||
        newProjectOpen ||
        terminalSession ||
        openPrAction ||
        prCheckUnavailable ||
        quotaOverride
      )
        return;

      const target = event.target;
      if (
        target instanceof HTMLElement &&
        target !== input &&
        (target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement ||
          target instanceof HTMLSelectElement ||
          target.isContentEditable)
      ) {
        return;
      }

      event.preventDefault();
      input.focus();
      input.select();
    };

    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [newProjectOpen, openPrAction, prCheckUnavailable, quotaOverride, spawnOpen, terminalSession]);

  const dashboard = (
    <TagsContext.Provider value={tagsContextValue}>
      <div className="flex min-h-dvh flex-col">
        <header className="sticky top-0 z-40 border-b border-[var(--color-border-default)] bg-[var(--color-bg-base)]">
          <div className="mx-auto flex min-h-10 max-w-[1500px] items-center gap-2.5 px-2 py-[7px] sm:px-5 lg:px-6">
            <BrandGlyph />
            <span className="inline-flex min-w-0">
              <ProjectMenu
                activeProjectName={activeProjectName}
                projects={filterProjectOptions}
                selectedProjectId={projectId}
                onSelectProject={syncProjectFilter}
                onNewProject={openNewProjectModal}
                onEdit={openEditProjectModal}
              />
            </span>
            <button
              aria-label="Filters"
              className={`inline-flex h-7 shrink-0 items-center gap-[7px] border px-[9px] uppercase tracking-meta transition ${
                activeFilterCount > 0
                  ? "border-[var(--color-accent)] text-[var(--color-accent)]"
                  : "border-[var(--color-border-default)] text-[var(--color-text-secondary)] hover:border-[var(--color-border-strong)]"
              }`}
              onClick={() => setFiltersOpen(true)}
              type="button"
            >
              <IconSliders />
              <span className="hidden text-label md:inline">Filters</span>
              {activeFilterCount > 0 ? (
                <span className="min-w-4 border border-[var(--color-accent)] px-1 text-center font-bold tabular-nums">
                  {activeFilterCount}
                </span>
              ) : null}
            </button>
            <div className="relative flex min-w-0 max-w-[32rem] flex-1 items-center">
              <div className="flex h-7 min-w-0 flex-1 items-center gap-[7px] border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-2 focus-within:border-[var(--color-accent)]">
                <svg
                  aria-hidden="true"
                  className="h-[13px] w-[13px] shrink-0 text-[var(--color-text-tertiary)]"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                >
                  <circle cx="11" cy="11" r="8" />
                  <path d="m21 21-4.35-4.35" />
                </svg>
                <input
                  aria-label="Filter sessions"
                  className="min-w-0 flex-1 border-none bg-transparent uppercase text-[var(--color-text-primary)] outline-none"
                  onChange={(event) => setSearchQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (isVoiceToggleHotkey(event)) {
                      event.preventDefault();
                      searchVoice.toggleRecording();
                    }
                  }}
                  placeholder={voicePlaceholder("Filter...", searchVoice, !isMobile)}
                  ref={searchInputRef}
                  value={searchQuery}
                />
                {searchQuery.length > 0 ? (
                  <button
                    aria-label="Clear dashboard search"
                    className={DASHBOARD_SEARCH_TOOL_BUTTON_CLASS}
                    onClick={() => {
                      setSearchQuery("");
                      searchInputRef.current?.focus();
                    }}
                    type="button"
                  >
                    <CloseIcon />
                  </button>
                ) : null}
                {searchVoice.canUseVoice ? (
                  <VoiceControls
                    borderless
                    className={DASHBOARD_SEARCH_TOOL_BUTTON_CLASS}
                    groupClassName="flex items-center gap-1"
                    voice={searchVoice}
                  />
                ) : null}
              </div>
              {searchVoice.voiceError ? (
                <div
                  className="absolute left-0 top-full z-10 mt-1 w-full border border-[var(--color-status-error-border)] bg-[var(--color-status-error-bg)] px-2 py-1.5 text-label text-[var(--color-status-error)]"
                  role="alert"
                >
                  {searchVoice.voiceError}
                </div>
              ) : searchVoice.recording || searchVoice.voiceBusy ? (
                <div className="absolute left-0 top-full z-10 mt-1 px-2 text-label text-[var(--color-text-tertiary)]">
                  <VoiceStatusHint voice={searchVoice} />
                </div>
              ) : null}
            </div>
            {hasActiveFilters ? (
              <button
                aria-label="Reset all filters"
                className="h-7 shrink-0 border border-[var(--color-border-default)] px-2 uppercase text-[var(--color-text-secondary)] transition hover:border-[var(--color-accent)] hover:text-[var(--color-accent)]"
                onClick={resetAllFilters}
                type="button"
              >
                Reset
              </button>
            ) : null}
            <button
              aria-label="Spawn Shepherd"
              className="ml-auto inline-flex h-7 w-7 shrink-0 items-center justify-center border border-[var(--color-border-default)] bg-transparent text-[var(--color-text-secondary)] transition hover:border-[var(--color-border-strong)] hover:text-[var(--color-text-primary)]"
              onClick={openShepherdSpawnModal}
              title="Spawn Shepherd"
              type="button"
            >
              <IconShepherd />
            </button>
            {!isMobile ? (
              <button
                className="inline-flex h-7 shrink-0 items-center gap-[7px] whitespace-nowrap border border-[var(--color-accent)] bg-[var(--color-accent)] px-[11px] font-bold uppercase text-[var(--color-text-inverse)] transition hover:bg-[var(--color-accent-hover)]"
                onClick={openSpawnModal}
                type="button"
              >
                <IconPlus className="h-3 w-3" />
                Spawn Session
              </button>
            ) : null}
          </div>
        </header>

        {isMobile && !spawnOpen && !terminalSession ? (
          <button
            aria-label="Spawn Session"
            className="fixed bottom-[38px] right-3.5 z-[35] flex h-12 w-12 items-center justify-center border border-[var(--color-accent)] bg-[var(--color-accent)] text-[var(--color-text-inverse)] shadow-overlay transition hover:bg-[var(--color-accent-hover)]"
            onClick={openSpawnModal}
            type="button"
          >
            <IconPlus className="h-4 w-4" />
          </button>
        ) : null}

        {cronOpen ? (
          <CronJobsModal
            initialProjectId={projectId}
            onClose={() => setCronOpen(false)}
            projects={filterProjectOptions}
          />
        ) : null}
        {filtersOpen ? (
          <FiltersModal
            activeFilterCount={activeFilterCount}
            activeStatFilter={activeStatFilter}
            activeTagFilters={activeTagFilters}
            agentFilter={agentFilter}
            agentOptions={AGENT_OPTIONS.map((agent) => ({
              id: agent,
              count: agentCounts.get(agent) ?? 0,
            }))}
            allAgentsCount={allAgentsCount}
            allProjectsCount={allProjectsCount}
            allStatusesCount={allStatusesCount}
            allTagsCount={allTagsCount}
            onClearAgents={clearAgentFilters}
            onClearAll={resetAllFilters}
            onClearTags={clearTagFilters}
            onClose={() => setFiltersOpen(false)}
            onPrReadyOnlyChange={setPrReadyOnly}
            onSelectProject={syncProjectFilter}
            onSelectStatus={selectStatFilter}
            onToggleAgent={toggleAgentFilter}
            onToggleTag={(tag) =>
              setActiveTagFilters((current) =>
                current.includes(tag) ? current.filter((name) => name !== tag) : [...current, tag],
              )
            }
            prReadyCount={prReadyCount}
            prReadyLoaded={prReady.loaded}
            prReadyOnly={prReadyOnly}
            projectId={projectId}
            projectOptions={filterProjectOptions.map((project) => ({
              id: project.id,
              name: project.name,
              count: projectCounts.get(project.id) ?? 0,
            }))}
            statusOptions={ATTENTION_ZONE_ORDER.map((level) => ({
              level,
              label: ATTENTION_LANE_META[level].label,
              color: toneColor(ATTENTION_LANE_META[level].tone),
              icon: STATUS_LANE_ICONS[level],
              count:
                level === "done" && (!showHistory || !sessionReadComplete) ? null : stats[level],
            }))}
            tagOptions={filterTagCatalog.map((tag) => ({
              name: tag.name,
              color: tag.color,
              count: tagCounts.get(tag.name) ?? 0,
            }))}
          />
        ) : null}

        <main className="mx-auto flex w-full max-w-[1500px] flex-1 flex-col px-2 py-4 pb-8 sm:px-5 lg:px-6">
          {newProjectOpen ? (
            <NewProjectModal
              displayName={newProjectDisplayName}
              prefix={newProjectPrefix}
              path={newProjectPath}
              error={newProjectError}
              missingPath={newProjectMissingPath}
              submitting={newProjectSubmitting}
              onDisplayNameChange={setNewProjectDisplayName}
              onPrefixChange={setNewProjectPrefix}
              onPathChange={(value) => {
                setNewProjectPath(value);
                setNewProjectMissingPath(null);
              }}
              onSubmit={() => {
                void handleCreateProject();
              }}
              onCreateFolder={() => {
                void handleCreateFolderAndContinue();
              }}
              onClose={() => setNewProjectOpen(false)}
            />
          ) : null}

          {editingProject ? (
            <EditProjectModal
              project={editingProject}
              displayName={editProjectDisplayName}
              prefix={editProjectPrefix}
              path={editProjectPath}
              error={editProjectError}
              submitting={editProjectSubmitting}
              deleting={editProjectDeleting}
              onDisplayNameChange={setEditProjectDisplayName}
              onPrefixChange={setEditProjectPrefix}
              onPathChange={setEditProjectPath}
              onSubmit={() => {
                void handleUpdateProject();
              }}
              onDelete={() => {
                void handleDeleteEditingProject();
              }}
              onClose={closeEditProjectModal}
            />
          ) : null}

          {projectActionError ? (
            <div
              className="mb-3 border border-[var(--color-status-error)] bg-[var(--color-status-error)]/10 px-2 py-1.5 text-[var(--color-status-error)]"
              role="alert"
            >
              {projectActionError}
            </div>
          ) : null}

          {spawnOpen ? (
            <SpawnModal
              agent={spawnAgent}
              agentAriaLabel="Spawn agent"
              attachments={spawnFiles.attachments}
              canClose={!spawning}
              clearLabel={
                canClearRestoredTake ? "Clear prompt and leave Take" : "Clear spawn prompt"
              }
              history={{
                entries: spawnHistory.entries,
                onSelect: changeSpawnPrompt,
              }}
              mode={{
                kind: "spawn",
                onClearDraft: spawnDraftRestored ? clearRestoredSpawnDraft : undefined,
                branchConflict: !spawnTakeSessionId && spawnBranchConflict,
                trackerUrl: spawnTrackerUrl,
                trackerLabel: spawnTrackerLabel,
                onLeaveTake: spawnTrackerUrl ? clearRestoredTake : undefined,
                takeCanLeave: Boolean(
                  spawnRestoredTake || spawnTakeNeedsProject || spawnTakeSessionId || spawnError,
                ),
                project: {
                  value: spawnTakeNeedsProject ? "" : spawnProjectId,
                  disabled: spawnTakeProjectBound,
                  loading: !projectsKnown,
                  placeholder: spawnProjectPlaceholder,
                  onChange: (next) => {
                    if (!spawningRef.current) syncSpawnProject(next);
                  },
                  options: spawnProjectOptions,
                },
                model: {
                  value: spawnModel,
                  reasoningIntent: spawnReasoningIntent,
                  onReasoningChange: setSpawnReasoningIntent,
                  onChange: (next) => {
                    if (next === null) setSpawnModelExplicit(false);
                    setSpawnModel(next);
                  },
                  onPick: (next) => {
                    setSpawnModelExplicit(true);
                    setSpawnModel(next);
                  },
                  spawnDefaults:
                    spawnModelHistoryPending && !spawnDefaults.loading
                      ? { ...spawnDefaults, loading: true }
                      : spawnDefaults,
                  carry: null,
                  lastUsedModel: lastUsedSpawnModel,
                  onResolvedChange: updateSpawnModelResolution,
                },
                ...(spawnModeOptions.length > 0
                  ? {
                      sessionMode: {
                        value: effectiveSessionMode ?? "",
                        onChange: (next: string) => {
                          setSpawnSessionMode(next === "" ? null : next);
                        },
                        options: spawnModeOptions,
                      },
                    }
                  : {}),
                auth: {
                  projectId: spawnTargetProjectId,
                  value: spawnAuthChoice,
                  onChange: (next) => {
                    if (spawnAgent === "claude") invalidateSpawnAccountPreview();
                    setSpawnAuthChoice(next);
                    clearSpawnQuotaRefusal();
                  },
                },
                branch: {
                  value: spawnBranch,
                  onChange: (next) => {
                    spawnBranchExplicitRef.current = next.trim().length > 0;
                    setSpawnBranch(next);
                  },
                  onBlur: () => {
                    const normalizedBranch = normalizeBranchName(spawnBranch);
                    spawnBranchExplicitRef.current &&= normalizedBranch.length > 0;
                    setSpawnBranch(normalizedBranch);
                  },
                },
                workspaceMode: {
                  value: spawnWorkspaceMode,
                  onChange: confirmSpawnWorkspaceMode,
                },
                planMode: {
                  value: spawnPlanMode,
                  onChange: (next) => {
                    setSpawnPlanMode(next);
                  },
                },
                selfDestruct: {
                  value: spawnSelfDestruct,
                  onChange: (next) => {
                    setSpawnSelfDestruct(next);
                  },
                },
                steps: {
                  items: spawnSteps,
                  onUpdate: updateStep,
                  onAdd: addStep,
                  onRemove: removeStep,
                },
                branchNotesSlot: (
                  <>
                    {spawnPreflightUsage || spawnPreflightStatus !== "idle" ? (
                      <div aria-live="polite" className="space-y-1">
                        {spawnPreflightUsage ? (
                          <p className="text-[var(--color-text-tertiary)]">
                            Pre-flight tokens:{" "}
                            {spawnPreflightUsage.status === "measured" ||
                            spawnPreflightUsage.status === "partial"
                              ? spawnPreflightUsage.totalTokens.toLocaleString()
                              : "unavailable"}
                            {spawnPreflightUsage.status === "partial" ? " · partial" : ""}
                          </p>
                        ) : null}
                        {spawnPreflightStatus === "pending" ? (
                          <p role="status" className="text-[var(--color-text-secondary)]">
                            Checking branch preview…
                          </p>
                        ) : null}
                        {spawnPreflightStatus === "error" ? (
                          <p role="status" className="text-[var(--color-text-secondary)]">
                            No branch preview. Token usage may still count.
                          </p>
                        ) : null}
                      </div>
                    ) : null}
                    {normalizedBranchPreview && normalizedBranchPreview !== spawnBranch ? (
                      <p className="text-[var(--color-text-tertiary)]">
                        will create {normalizedBranchPreview}
                      </p>
                    ) : null}
                    {showSharedCheckoutAdvisory ? (
                      <p className="text-[var(--color-status-attention)]">
                        This branch is already checked out. Shared can only use the project’s
                        current branch.
                      </p>
                    ) : null}
                    {branchExists && branchExists.exists && !branchExists.checkedOutAt ? (
                      <p className="text-[var(--color-text-tertiary)]">
                        branch already exists — will attach instead of creating new
                      </p>
                    ) : null}
                    {branchExists && !branchExists.exists && branchExists.remote ? (
                      <p className="text-[var(--color-text-tertiary)]">
                        exists on origin — will track it
                      </p>
                    ) : null}
                  </>
                ),
                conditions: {
                  value: spawnSelfDestructConditions,
                  onChange: setSpawnSelfDestructConditions,
                },
                baseBranch: {
                  value: spawnDefaultBranch,
                  onChange: setSpawnDefaultBranch,
                },
              }}
              filesPending={spawnFiles.reading}
              onAddFiles={(files) => {
                if (!spawningRef.current) void spawnFiles.addFiles(files);
              }}
              onAgentChange={(next) => {
                if (next === spawnAgent) return;
                if (spawnAgent === "claude" || next === "claude") invalidateSpawnAccountPreview();
                setSpawnAgent(next);
                updateSpawnModelResolution(false, null);
                setDismissedSpawnModelError(null);
                setSpawnAuthChoice(null);
                setSpawnModel(null);
                setSpawnModelExplicit(false);
                setSpawnReasoningIntent(initialReasoningIntent(false));
                clearSpawnQuotaRefusal();
              }}
              onClose={closeSpawnModal}
              onPromptChange={changeSpawnPrompt}
              onPromptClear={canClearRestoredTake ? clearRestoredTake : clearSpawnPrompt}
              onRemoveAttachment={spawnFiles.removeAttachment}
              error={spawnBanner}
              onSubmit={() => void handleSpawn()}
              prompt={spawnPrompt}
              promptAriaLabel="Prompt..."
              promptPlaceholder="Give the agent something to chew on. / for commands"
              promptRef={spawnPromptRef}
              slashEndpoint={
                spawnTargetProjectId
                  ? `/api/projects/${encodeURIComponent(spawnTargetProjectId)}/slash-commands?agent=${encodeURIComponent(spawnAgent)}`
                  : null
              }
              submitBusyAriaLabel="Spawning session"
              submitDisabled={spawning || spawnFiles.reading || spawnBlocked}
              submitLabel="Spawn"
              submitting={spawning}
              title="Spawn Session"
              voice={voice}
            />
          ) : null}

          <AuthAlertsBanner />

          {waitingForRows ? <CenteredLoader className="flex-1" label="Loading dashboard" /> : null}

          {incompleteSessionRead ? (
            <p className="mt-5 text-[var(--color-text-secondary)]" role="status">
              {data
                ? "Session list incomplete. Retrying automatically."
                : "Could not load sessions. Retrying automatically."}
            </p>
          ) : null}

          {!waitingForRows && !incompleteSessionRead && !hasVisibleRows ? (
            <section className="mt-5">
              <EmptyState message={emptyStateMessage} />
              {hasActiveFilters ? (
                <div className="mt-3 flex justify-center">
                  <button
                    className="border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-3 py-1.5 font-bold uppercase text-[var(--color-text-primary)] transition hover:border-[var(--color-accent)] hover:text-[var(--color-accent)]"
                    onClick={resetAllFilters}
                    type="button"
                  >
                    Reset Filters
                  </button>
                </div>
              ) : null}
            </section>
          ) : null}

          {!loading && hasVisibleRows ? (
            <section className="mt-5 space-y-4">
              {hasVisibleBacklog ? (
                <BacklogZone
                  items={visibleBacklog}
                  projectNameMap={projectNameMap}
                  canTake={canTakeBacklog}
                  onTake={openBacklogSpawnModal}
                  collapsed={!backlogExpanded}
                  onToggle={toggleBacklog}
                />
              ) : null}
              {visibleLevels.map((level) => (
                <AttentionZone
                  key={level}
                  collapsed={isMobile ? collapsedLevels.has(level) : undefined}
                  level={level}
                  onCompleteSession={handleCompleteSession}
                  onOpenTerminal={openTerminal}
                  onRestoreSession={handleRestoreSession}
                  onSessionAction={handleRowAction}
                  onOpenRequest={openRequest}
                  projectFilterId={projectId || undefined}
                  onToggle={isMobile ? toggleCollapsed : undefined}
                  rows={grouped[level]}
                />
              ))}
            </section>
          ) : null}

          {terminalSession ? (
            <TerminalModal
              key={terminalKey}
              onClose={() => syncTerminalFilter(null)}
              onOpenRequest={openRequest}
              requestOpen={!!askSession}
              requestPending={requestPending}
              session={terminalSession}
            />
          ) : null}
          {askSession ? (
            <div className="relative z-[100]" ref={setOverlayContainer}>
              <NeedsInputDialog
                overlayContainer={overlayContainer}
                session={liveAsk && !liveAsk.requestNeedsDetail ? liveAsk : askSession}
                onAnswered={() => {
                  void queryClient.invalidateQueries({ queryKey: sessionsQueryKey });
                  if (terminalSession)
                    void queryClient.invalidateQueries({ queryKey: terminalQueryKey });
                }}
                onClose={() => setAskSession(null)}
              />
            </div>
          ) : null}
          {actionDialogs.dialogs}
          {openPrAction ? (
            <OpenPrActionDialog
              busy={openPrActionBusy === openPrAction}
              onAction={(action) => void handleOpenPrAction(action)}
              onCancel={() => setOpenPrAction(null)}
              payload={openPrAction.payload}
            />
          ) : null}
          {quotaOverride ? (
            <QuotaOverrideDialog
              busy={quotaOverrideBusy}
              onCancel={() => setQuotaOverride(null)}
              onConfirm={() => void handleQuotaOverride()}
              payload={quotaOverride.payload}
              verb={QUOTA_OVERRIDE_VERBS[quotaOverride.action]}
            />
          ) : null}
          {prCheckUnavailable ? (
            <GithubRateLimitDialog
              busy={prCheckUnavailableBusy === prCheckUnavailable}
              onCancel={() => setPrCheckUnavailable(null)}
              onRetry={() => void handlePrCheckUnavailable({})}
              onSkip={() => void handlePrCheckUnavailable({ skipPrCheck: true })}
              payload={prCheckUnavailable.payload}
            />
          ) : null}
        </main>
        <div className={terminalSession ? "relative z-[95]" : undefined}>
          <ToastViewport toasts={toasts} onDismiss={dismissToast} />
        </div>
        <StatusBar onOpenCron={() => setCronOpen(true)} sessionsKey={sessionsQueryKey} />
      </div>
    </TagsContext.Provider>
  );
  return <ShortcutHints phone={isMobile}>{dashboard}</ShortcutHints>;
}
