"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useBackendConnection } from "@/lib/backend-connection-context";
import { formatRelativeTime } from "@/lib/format";
import { useFooterPopover } from "@/lib/footer-popover";
import { readResponsePayload, responseErrorMessage } from "@/lib/json-payload";
import { updateSeverity, type UpdateSeverity } from "@/lib/semver";
import { WarningOutlineIcon } from "@/components/icons/WarningOutlineIcon";
import { RollbackOutlineIcon } from "@/components/icons/RollbackOutlineIcon";
import {
  isRuntimeInfoResponse,
  useVersionSwitch,
  type RuntimeInfoResponse,
} from "@/lib/version-switch-context";
import { SwitchVersionDialog } from "@/components/SwitchVersionDialog";
import {
  ALERT_BOX_CLASS,
  FOOTER_SLOT_CLASS,
  FooterPanel,
  TOUCH_BUTTON_CLASS,
} from "@/components/FooterPanel";
import { CHECKBOX_CLASS, SECONDARY_BUTTON_CLASS } from "@/design/classes";
import { PHONE_QUERY, useMediaQuery } from "@/hooks/useMediaQuery";

// Single source for the severity -> version color. Trigger label, alert icon,
// and the dropdown "latest" tag all read from here so they never drift apart.
const SEVERITY_TEXT_CLASS: Record<UpdateSeverity, string> = {
  none: "text-[var(--color-status-attention)]",
  update: "text-[var(--color-status-attention)]",
  major: "text-[var(--color-status-error)]",
};

interface ReleaseEntry {
  tag: string;
  publishedAt: string;
}

// Present while the daemon holds a record the operator must see:
//   rolled_back/install_unhealthy — a failed switch that changed the host.
//   interrupted_unknown           — a failed switch that died unattributed;
//                                   whether it changed the host is unknown.
// The above three clear server-side by the operator acting on the update
// path — re-arming Auto, or any Switch.
//   restart_skipped                — a SUCCEEDED switch that installed but
//                                   could not restart the services. Clears on
//                                   its own once the running version matches.
type UpdateFailureKind =
  | "rolled_back"
  | "install_unhealthy"
  | "interrupted_unknown"
  | "restart_skipped";

interface UpdateFailure {
  version: string;
  failureKind: UpdateFailureKind;
  initiator: "auto" | "manual";
}

interface RuntimeVersionsResponse {
  current: string;
  available: ReleaseEntry[];
  autoUpdate?: boolean;
  stale?: boolean;
  registryError?: string;
  updateFailure?: UpdateFailure;
}

interface SwitchSuccess {
  accepted: true;
  version: string;
  autoUpdate?: boolean;
}

interface AutoUpdateSuccess {
  autoUpdate: boolean;
}

interface SwitchInProgress {
  error: string;
  inProgress: true;
  version: string;
}

function isReleaseEntry(value: unknown): value is ReleaseEntry {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { tag: unknown }).tag === "string" &&
    typeof (value as { publishedAt: unknown }).publishedAt === "string"
  );
}

function isUpdateFailure(value: unknown): value is UpdateFailure {
  if (typeof value !== "object" || value === null) return false;
  const failure = value as { version: unknown; failureKind: unknown; initiator: unknown };
  return (
    typeof failure.version === "string" &&
    (failure.failureKind === "rolled_back" ||
      failure.failureKind === "install_unhealthy" ||
      failure.failureKind === "interrupted_unknown" ||
      failure.failureKind === "restart_skipped") &&
    (failure.initiator === "auto" || failure.initiator === "manual")
  );
}

function isRuntimeVersionsResponse(value: unknown): value is RuntimeVersionsResponse {
  if (typeof value !== "object" || value === null) return false;
  const record = value as {
    current: unknown;
    available: unknown;
    autoUpdate?: unknown;
    updateFailure?: unknown;
  };
  if (typeof record.current !== "string") return false;
  if (!Array.isArray(record.available)) return false;
  if (record.autoUpdate !== undefined && typeof record.autoUpdate !== "boolean") return false;
  if (record.updateFailure !== undefined && !isUpdateFailure(record.updateFailure)) return false;
  return record.available.every(isReleaseEntry);
}

// The suspension clause only where it is true. The daemon disarms `autoUpdate`
// for its own attempts only, and `autoUpdate` is off by default, so "off" alone
// proves nothing: a manual rollback on a host that never armed it suspended
// nothing, and an auto one the operator re-armed by hand is no longer suspended.
function updateSuspended(failure: UpdateFailure, autoUpdateOn: boolean): boolean {
  return failure.failureKind !== "restart_skipped" && failure.initiator === "auto" && !autoUpdateOn;
}

/** Version as drawn: a release number gains its "v" ("0.42.1" → "v0.42.1"); "dev" and "…" stay. */
function versionLabel(version: string): string {
  return /^\d/.test(version) ? `v${version}` : version;
}

function updateFailureNotice(
  failure: UpdateFailure,
  autoUpdateOn: boolean,
): { title: string; detail: string } {
  const version = versionLabel(failure.version);
  if (failure.failureKind === "restart_skipped")
    return {
      title: `${version} installed, restart required`,
      detail: "Services were not restarted. Restart Spur to finish.",
    };
  const paused = updateSuspended(failure, autoUpdateOn) ? " Auto-update paused." : "";
  if (failure.failureKind === "interrupted_unknown")
    return {
      title: `Update to ${version} interrupted`,
      detail: `The host may have changed. Switch to a known version below.${paused}`,
    };
  return {
    title: `Update to ${version} failed`,
    detail:
      failure.failureKind === "rolled_back"
        ? `An automatic rollback happened.${paused}`
        : `Not rolled back. Switch to a working version below.${paused}`,
  };
}

function isSwitchSuccess(value: unknown): value is SwitchSuccess {
  if (typeof value !== "object" || value === null) return false;
  const v = value as { accepted?: unknown; version?: unknown; autoUpdate?: unknown };
  if (v.accepted !== true || typeof v.version !== "string") return false;
  return v.autoUpdate === undefined || typeof v.autoUpdate === "boolean";
}

function isAutoUpdateSuccess(value: unknown): value is AutoUpdateSuccess {
  if (typeof value !== "object" || value === null) return false;
  return typeof (value as { autoUpdate?: unknown }).autoUpdate === "boolean";
}

function isSwitchInProgress(value: unknown): value is SwitchInProgress {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  return (
    typeof result.error === "string" &&
    result.inProgress === true &&
    typeof result.version === "string"
  );
}

function messageForSwitchError(
  status: number,
  payload: unknown,
  daemonError: string | null,
): string {
  if (status === 409 && isSwitchInProgress(payload)) {
    return `Update to ${payload.version} is already in progress.`;
  }
  if (status === 409 && daemonError === "running from source checkout") {
    return "Cannot switch — daemon is running from a source checkout.";
  }
  if (status === 503 && daemonError === "npm registry unreachable") {
    return "npm registry unreachable — try again in a minute.";
  }
  if (status === 400 && daemonError === "version not in registry") {
    return "Version not available in the npm registry yet.";
  }
  if (status === 400 && daemonError === "invalid version") {
    return "Version is not a valid semver release.";
  }
  return "Switch failed. Check the daemon log and try again.";
}

export function VersionMenu() {
  const phone = useMediaQuery(PHONE_QUERY);
  const popover = useFooterPopover({ hover: !phone });
  const { phase: switchPhase, startSwitch, dismiss: dismissVersionSwitch } = useVersionSwitch();
  const { version: heartbeatVersion } = useBackendConnection();
  const [pending, setPending] = useState<string | null>(null);
  const [heartbeatPulse, setHeartbeatPulse] = useState<{
    version: string | null;
    key: number;
  }>({ version: null, key: 0 });
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const autoUpdateInFlight = useRef(false);
  const queryClient = useQueryClient();

  const infoQuery = useQuery<RuntimeInfoResponse>({
    queryKey: ["runtime", "info"],
    queryFn: async ({ signal }) => {
      const response = await fetch("/api/runtime/info", { signal });
      if (!response.ok) throw new Error(`runtime info ${response.status}`);
      const payload: unknown = await response.json();
      if (!isRuntimeInfoResponse(payload)) {
        throw new Error("Unexpected runtime info shape");
      }
      return payload;
    },
  });

  const versionsQuery = useQuery<RuntimeVersionsResponse>({
    queryKey: ["runtime", "versions"],
    queryFn: async ({ signal }) => {
      const response = await fetch("/api/runtime/versions", { signal });
      if (!response.ok) throw new Error(`runtime versions ${response.status}`);
      const payload: unknown = await response.json();
      if (!isRuntimeVersionsResponse(payload)) {
        throw new Error("Unexpected runtime versions shape");
      }
      return payload;
    },
    staleTime: 60_000,
    refetchOnMount: true,
    // The footer never unmounts, so without this nothing ever refetches: a
    // daemon-side disarm and the rollback notice behind it would only show up
    // after a reload.
    refetchInterval: 60_000,
  });

  const switchMutation = useMutation<SwitchSuccess, Error, string>({
    mutationFn: async (version) => {
      const response = await fetch("/api/runtime/versions/switch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version }),
      });
      const payload = await readResponsePayload(response);
      if (response.status !== 202 || !isSwitchSuccess(payload)) {
        const daemonError = responseErrorMessage(payload, "");
        throw new Error(messageForSwitchError(response.status, payload, daemonError || null));
      }
      return payload;
    },
    onSuccess: (result) => {
      // Load-bearing, not decorative: when the confirmation poll exhausts its
      // 30 attempts the page never reloads (version-switch-context.tsx's
      // poll-exhaustion path), so the 60s-stale versions cache would
      // otherwise show a checked box against a daemon that already disarmed.
      // Same reason drops `updateFailure`: the daemon supersedes the failed
      // record with the `running` one for this switch, and the operator is
      // owed the notice going away the moment they act on it.
      queryClient.setQueryData<RuntimeVersionsResponse>(["runtime", "versions"], (old) =>
        old ? { ...old, autoUpdate: result.autoUpdate ?? false, updateFailure: undefined } : old,
      );
      startSwitch(result.version);
      setPending(null);
      popover.dismiss();
      triggerRef.current?.focus();
    },
  });

  const autoUpdateMutation = useMutation<AutoUpdateSuccess, Error, boolean>({
    mutationFn: async (enabled) => {
      const response = await fetch("/api/runtime/auto-update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
      const payload = await readResponsePayload(response);
      if (!response.ok || !isAutoUpdateSuccess(payload)) {
        throw new Error(responseErrorMessage(payload, "Failed to update Auto setting."));
      }
      return payload;
    },
    onSuccess: (result) => {
      queryClient.setQueryData<RuntimeVersionsResponse>(["runtime", "versions"], (old) =>
        old
          ? {
              ...old,
              autoUpdate: result.autoUpdate,
              // Re-arming is the operator answering a failed record, and the
              // daemon clears it on that same request — but only a `failed`
              // record (clearFailedDeploySwitchRecord never touches a
              // `succeeded` one). A restart_skipped notice rides a `succeeded`
              // record, so it survives this write and must stay on screen,
              // not flicker off until the next 60s poll brings it back.
              ...(result.autoUpdate && old.updateFailure?.failureKind !== "restart_skipped"
                ? { updateFailure: undefined }
                : {}),
            }
          : old,
      );
    },
    onSettled: () => {
      autoUpdateInFlight.current = false;
    },
  });

  const triggerLabel = (() => {
    // The 5s heartbeat already holds the daemon's current version, far more
    // often than infoQuery's single per-mount fetch. Ahead of the rest of
    // the ladder so an out-of-band upgrade moves the label with no reload.
    if (heartbeatVersion) return heartbeatVersion;
    if (infoQuery.isError) return "dev";
    if (infoQuery.data) return infoQuery.data.version;
    return "…";
  })();

  const available = versionsQuery.data?.available ?? [];
  // `||`, not `??`: an empty version from either source must fall through to
  // the next one, matching the `{current || triggerLabel}` fallback below.
  const current = heartbeatVersion || versionsQuery.data?.current || infoQuery.data?.version || "";
  const latest = available[0]?.tag ?? "";
  const severity = updateSeverity(latest, current);
  const updateAvailable = severity !== "none";
  const autoUpdateOn = versionsQuery.data?.autoUpdate ?? false;
  // Gated on the notice, never on severity: an install that failed and was not
  // rolled back leaves the host running the newest release, i.e. severity
  // "none", and that is exactly the state that must not stay invisible.
  const updateFailure = versionsQuery.data?.updateFailure ?? null;

  useEffect(() => {
    if (!heartbeatVersion) return;
    setHeartbeatPulse((current) => {
      if (current.version === heartbeatVersion) return current;
      return {
        version: heartbeatVersion,
        key: current.version === null ? current.key : current.key + 1,
      };
    });
  }, [heartbeatVersion]);

  const handleCancel = useCallback(() => {
    if (switchMutation.isPending) return;
    setPending(null);
    switchMutation.reset();
  }, [switchMutation]);

  const handleConfirm = useCallback(() => {
    if (!pending) return;
    switchMutation.mutate(pending);
  }, [pending, switchMutation]);

  const dialogStatus: "idle" | "pending" | "error" = (() => {
    if (switchMutation.isPending) return "pending";
    if (switchMutation.isError) return "error";
    return "idle";
  })();
  const dialogErrorMessage = switchMutation.error?.message ?? null;

  const restartSkipped = updateFailure?.failureKind === "restart_skipped";
  // restart_skipped installed fine and only asks for a restart: attention, not a failure.
  const labelClass = updateFailure
    ? restartSkipped
      ? `font-bold ${SEVERITY_TEXT_CLASS.update}`
      : "font-bold text-[var(--color-status-error)]"
    : severity === "none"
      ? "font-normal text-[var(--color-text-tertiary)]"
      : `font-bold ${SEVERITY_TEXT_CLASS[severity]}`;
  const autoWord =
    updateFailure && updateSuspended(updateFailure, autoUpdateOn)
      ? { text: "paused", className: "text-[var(--color-status-attention)]" }
      : autoUpdateOn
        ? { text: "on", className: "text-[var(--color-status-ready)]" }
        : { text: "off", className: "text-[var(--color-text-tertiary)]" };
  const notice = updateFailure ? updateFailureNotice(updateFailure, autoUpdateOn) : null;
  const releaseNote = (tag: string, isCurrent: boolean, isLatest: boolean) => {
    if (updateFailure?.version === tag) {
      return restartSkipped
        ? { text: "installed", className: SEVERITY_TEXT_CLASS.update }
        : { text: "failed", className: "text-[var(--color-status-error)]" };
    }
    if (isCurrent) return { text: "current", className: "text-[var(--color-text-tertiary)]" };
    if (isLatest && updateAvailable)
      return { text: "latest", className: SEVERITY_TEXT_CLASS[severity] };
    return null;
  };

  return (
    <div
      ref={popover.containerRef}
      className="min-w-0"
      onBlur={popover.onBlur}
      onMouseEnter={popover.onMouseEnter}
      onMouseLeave={popover.onMouseLeave}
    >
      <button
        ref={triggerRef}
        aria-expanded={popover.open}
        aria-haspopup="true"
        aria-label={`Show Spur version information${
          updateFailure
            ? updateFailure.failureKind === "restart_skipped"
              ? ", update installed, restart required"
              : updateSuspended(updateFailure, autoUpdateOn)
                ? ", update failed, auto-update is suspended"
                : ", update failed"
            : severity === "major"
              ? ", major update available"
              : severity === "update"
                ? ", update available"
                : ""
        }`}
        className={`${FOOTER_SLOT_CLASS} max-w-full min-w-0 px-1.5`}
        data-testid="version-slot"
        type="button"
        onClick={popover.toggle}
      >
        <span
          key={heartbeatPulse.key}
          className={`min-w-0 max-w-[24ch] truncate ${
            heartbeatPulse.key === 0
              ? ""
              : "motion-safe:animate-pulse motion-safe:[animation-duration:800ms] motion-safe:[animation-iteration-count:1]"
          } ${labelClass}`}
          data-severity={severity}
          title={triggerLabel}
        >
          {versionLabel(triggerLabel)}
        </span>
        {/* The notice wins the icon slot: one glyph, never two. The popover
            still lists every release, so no severity information is lost.
            The colour is the token, not SEVERITY_TEXT_CLASS: a rollback is not
            a severity, so a recolour of `major` must not drag it along. */}
        {updateFailure && !restartSkipped ? (
          <RollbackOutlineIcon
            className="h-3 w-3 shrink-0 text-[var(--color-status-error)]"
            data-testid="version-rollback-icon"
          />
        ) : restartSkipped ? (
          <WarningOutlineIcon
            className={`h-3 w-3 shrink-0 ${SEVERITY_TEXT_CLASS.update}`}
            data-testid="version-alert-icon"
          />
        ) : severity === "none" ? null : (
          <WarningOutlineIcon
            className={`h-3 w-3 shrink-0 ${SEVERITY_TEXT_CLASS[severity]}`}
            data-testid="version-alert-icon"
          />
        )}
      </button>
      <FooterPanel
        align="right"
        closeOnEscape={pending === null}
        label="Spur version"
        open={popover.open && switchPhase === "idle"}
        title="Version"
        triggerRef={triggerRef}
        variant="compact"
        widthClass="w-[320px]"
        onClose={popover.dismiss}
      >
        <div className="flex items-center justify-between gap-3 border-b border-[var(--color-border-subtle)] pb-2">
          <span className="min-w-0 truncate text-[var(--color-text-secondary)]">
            Spur{" "}
            <b className="font-bold text-[var(--color-text-primary)]">
              {versionLabel(current || triggerLabel)}
            </b>
          </span>
          <label
            className={`flex shrink-0 items-center gap-1.5 text-[var(--color-text-secondary)] ${
              autoUpdateMutation.isPending ? "cursor-not-allowed" : "cursor-pointer"
            }`}
            onPointerDown={(event) => {
              // Pending pointer hits land on the label. Keep focus on the checkbox.
              if (autoUpdateInFlight.current || autoUpdateMutation.isPending)
                event.preventDefault();
            }}
            title="Update automatically as soon as a new version is detected"
          >
            <span
              className={`inline-flex items-center gap-1.5 ${autoUpdateMutation.isPending ? "opacity-50" : ""}`}
            >
              Auto-update
              <b className={`font-bold ${autoWord.className}`} data-testid="version-auto-word">
                {autoWord.text}
              </b>
            </span>
            <input
              aria-label="Auto update"
              // Native disabling blurs the checkbox and dismisses the panel.
              aria-disabled={autoUpdateMutation.isPending || undefined}
              checked={autoUpdateOn}
              // Phone sheet draws the large 16px box.
              className={`${CHECKBOX_CLASS} aria-disabled:pointer-events-none aria-disabled:opacity-50 max-sm:h-4 max-sm:w-4`}
              type="checkbox"
              onChange={(event) => {
                if (autoUpdateInFlight.current || autoUpdateMutation.isPending) return;
                autoUpdateInFlight.current = true;
                autoUpdateMutation.mutate(event.target.checked);
              }}
            />
          </label>
        </div>
        {updateFailure && notice ? (
          <div
            className={`flex flex-col gap-0.5 border px-2 py-1.5 text-meta normal-case tracking-normal ${
              restartSkipped
                ? "border-[var(--color-status-attention-border)] bg-[var(--color-status-attention-bg)] text-[var(--color-status-attention)]"
                : "border-[var(--color-status-error-border)] bg-[var(--color-status-error-bg)] text-[var(--color-status-error)]"
            }`}
            data-kind={updateFailure.failureKind}
            data-testid="version-update-failure"
            role="alert"
          >
            <b className="font-bold text-[var(--color-text-secondary)]">{notice.title}</b>
            {notice.detail ? (
              <span className="text-[var(--color-text-secondary)]">{notice.detail}</span>
            ) : null}
            {/* PENDING A4: restart_skipped is text only, no Restart action. */}
          </div>
        ) : null}
        {/* The checkbox is the operator's way to clear the notice, so a
            refused write cannot be silent: the box snaps back to the server
            value and this says why. */}
        {autoUpdateMutation.isError ? (
          <div
            className={`${ALERT_BOX_CLASS} px-2 py-1.5`}
            data-testid="version-auto-update-error"
            role="alert"
          >
            {autoUpdateMutation.error.message}
          </div>
        ) : null}
        {/* PENDING A7: stale and registry lines keep today's plain copy. */}
        {versionsQuery.data?.stale ? (
          <div
            className="normal-case tracking-normal text-[var(--color-status-attention)]"
            data-testid="version-registry-stale"
          >
            npm registry unreachable — list may be outdated
          </div>
        ) : null}
        {available.length === 0 ? (
          <div className="normal-case tracking-normal text-[var(--color-text-secondary)]">
            {versionsQuery.data?.registryError
              ? "npm registry unreachable"
              : "No releases available"}
          </div>
        ) : (
          <ul className="flex max-h-48 flex-col gap-2 overflow-y-auto max-sm:gap-3">
            {available.map((release) => {
              const isCurrent = release.tag === current;
              const note = releaseNote(release.tag, isCurrent, release.tag === latest);
              const switchable = !isCurrent && note?.text !== "installed";
              return (
                <li
                  key={release.tag}
                  className="grid min-h-6 grid-cols-[64px_minmax(0,1fr)_auto_64px] items-center gap-x-2.5 text-meta normal-case tracking-normal max-sm:min-h-10 sm:touch:min-h-10"
                  data-current={isCurrent ? "true" : undefined}
                >
                  <b className="truncate font-bold text-[var(--color-text-primary)]">
                    {versionLabel(release.tag)}
                  </b>
                  <span
                    className={`text-label font-bold uppercase tracking-meta ${note?.className ?? ""}`}
                  >
                    {note?.text}
                  </span>
                  <span className="text-right text-[var(--color-text-tertiary)]">
                    {formatRelativeTime(release.publishedAt)}
                  </span>
                  {/* Action cell padding 2px 6px: rows with Switch stand 29px, the button 6px in from the edge. */}
                  <span className="flex justify-end px-1.5 py-0.5">
                    {switchable ? (
                      <button
                        aria-label={`Switch Spur to ${release.tag}`}
                        className={`${SECONDARY_BUTTON_CLASS} text-label tracking-meta ${TOUCH_BUTTON_CLASS}`}
                        data-testid={`switch-version-${release.tag}`}
                        disabled={switchMutation.isPending}
                        type="button"
                        onClick={() => {
                          dismissVersionSwitch();
                          switchMutation.reset();
                          setPending(release.tag);
                        }}
                      >
                        Switch
                      </button>
                    ) : null}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </FooterPanel>
      {pending !== null ? (
        <SwitchVersionDialog
          autoUpdate={autoUpdateOn}
          current={current}
          errorMessage={dialogErrorMessage}
          pending={pending}
          status={dialogStatus}
          onCancel={handleCancel}
          onConfirm={handleConfirm}
        />
      ) : null}
    </div>
  );
}
