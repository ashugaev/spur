"use client";

import { useEffect, useId, useRef, useState } from "react";
import {
  AuthAccountSelect,
  focusNextModelMenuItem,
  useSpawnAuthAccounts,
} from "@/components/AuthAccountSelect";
import { CheckIcon } from "@/components/icons/CheckIcon";
import { FavoriteIcon } from "@/components/icons/FavoriteIcon";
import { DeskAgentMark, SessionHeaderIcon } from "@/components/icons/SessionHeaderIcons";
import { Spinner } from "@/components/icons/Spinner";
import { useModelReasoning } from "@/components/ModelReasoningField";
import { useModelSelect } from "@/components/ModelSelect";
import { ReasoningSelect } from "@/components/ReasoningSelect";
import { Skeleton } from "@/components/Skeleton";
import type { SpawnModalProps } from "@/components/SpawnModal";
import { SpawnPanel } from "@/components/SpawnPanel";
import { FOCUS_RING_CLASS, ICON_BUTTON_CLASS, INPUT_CLASS } from "@/design/classes";
import { cn } from "@/lib/cn";

const MODEL_ROW = "group grid grid-cols-[auto_minmax(0,1fr)] hover:bg-[var(--color-hover-overlay)]";

export function SpawnModelMenu({
  agent,
  onAgentChange,
  agentAriaLabel,
  mode,
  submitting,
  open,
  onOpenChange,
  onReasoningAttentionChange,
}: Pick<SpawnModalProps, "agent" | "onAgentChange" | "agentAriaLabel" | "mode" | "submitting"> & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onReasoningAttentionChange: (message: string | null) => void;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const modelListRef = useRef<HTMLDivElement>(null);
  const selectionId = useId();
  const [query, setQuery] = useState("");
  const [accountsExpanded, setAccountsExpanded] = useState(false);
  const { model, auth } = mode;
  const accounts = useSpawnAuthAccounts(agent, open, Boolean(auth));
  const reasoningLabel =
    mode.kind === "respawn"
      ? "Respawn reasoning"
      : mode.kind === "desk"
        ? mode.phone
          ? "Agent reasoning"
          : "Desk spawn reasoning"
        : "Spawn reasoning";
  const { modelProps, reasoningProps, attention } = useModelReasoning({
    agent,
    carry: model.carry,
    lifecycle: mode.kind === "respawn",
    onChange: model.onChange,
    onReasoningChange: model.onReasoningChange,
    onValidityChange: model.onResolvedChange,
    reasoningIntent: model.reasoningIntent,
    reasoningLabel,
    spawnDefaults: model.spawnDefaults,
    submitting,
    value: model.value,
  });
  const catalog = useModelSelect(modelProps, query, model.lastUsedModel);

  useEffect(() => {
    onReasoningAttentionChange(attention);
  }, [attention, onReasoningAttentionChange]);

  useEffect(() => {
    if (open) return;
    setAccountsExpanded(false);
    setQuery("");
  }, [open]);

  const effort =
    reasoningProps.intent.kind === "explicit" || reasoningProps.intent.kind === "carried"
      ? reasoningProps.intent.level
      : null;
  const selectedLabel = catalog.loading ? null : catalog.selectedLabel;
  return (
    <>
      <button
        aria-describedby={selectionId}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={agentAriaLabel}
        className={cn(
          "flex min-h-11 min-w-0 items-center sm:min-h-6 sm:pointer-coarse:min-h-10 disabled:opacity-50",
          FOCUS_RING_CLASS,
        )}
        disabled={submitting}
        onClick={() => onOpenChange(!open)}
        ref={triggerRef}
        type="button"
      >
        <span
          className={cn(
            "flex h-6 min-w-0 items-center gap-1 border border-[var(--color-border-default)] px-1.5 text-meta text-[var(--color-text-secondary)] hover:bg-[var(--color-hover-overlay)]",
            open && "border-[var(--color-border-strong)] bg-[var(--color-hover-overlay)]",
          )}
        >
          {selectedLabel ? <DeskAgentMark agent={agent} /> : <Spinner className="size-3" />}
          <span className="truncate" id={selectionId} title={selectedLabel ?? undefined}>
            <span className="sr-only">{agent} </span>
            {selectedLabel ? (
              <span className="font-medium text-[var(--color-text-primary)]">{selectedLabel}</span>
            ) : (
              <Skeleton className="h-2 w-18" label="Resolving model" />
            )}
            {selectedLabel && effort ? ` · ${effort}` : null}
          </span>
          <span className="flex shrink-0 text-[var(--color-text-secondary)]">
            <SessionHeaderIcon>
              <path d="m6 9 6 6 6-6" />
            </SessionHeaderIcon>
          </span>
        </span>
      </button>
      <SpawnPanel
        onClose={() => onOpenChange(false)}
        open={open}
        side="above"
        title="Agent, account and model"
        triggerRef={triggerRef}
        widthClass="w-85"
      >
        <AuthAccountSelect
          {...accounts}
          choice={auth ? auth.value : null}
          agent={agent}
          disabled={submitting}
          expanded={accountsExpanded}
          onExpand={setAccountsExpanded}
          inheritedAccount={
            auth && mode.kind === "respawn" && model.carry?.agent === agent
              ? (mode.inheritedAuthAccountId ?? null)
              : undefined
          }
          onSelect={(next, choice) => {
            if (next !== agent) {
              setQuery("");
              onAgentChange(next);
            }
            if (next !== agent || choice !== auth?.value) auth?.onChange(choice);
            setAccountsExpanded(false);
          }}
        />
        {accountsExpanded ? null : (
          <>
            <div className="shrink-0 px-2 py-1.5">
              <input
                aria-label="Search models"
                className={cn(INPUT_CLASS, "h-11 w-full px-2 py-1 sm:h-7.5 sm:pointer-coarse:h-10")}
                data-spawn-autofocus
                disabled={submitting}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "ArrowDown") return;
                  const first = modelListRef.current?.querySelector<HTMLButtonElement>(
                    "[role=menuitemradio]:enabled",
                  );
                  if (first) {
                    event.preventDefault();
                    first.focus();
                  }
                }}
                placeholder="Search models"
                type="search"
                value={query}
              />
            </div>
            <div
              aria-label="Model"
              className="max-h-59 min-h-0 overflow-y-auto overscroll-contain"
              onKeyDown={focusNextModelMenuItem}
              ref={modelListRef}
              role="menu"
            >
              {catalog.loading ? (
                <div className="px-3 py-2">
                  <Skeleton className="h-4 w-28" label="Loading models" />
                </div>
              ) : null}
              {!catalog.loading && catalog.error ? (
                <div className="px-3 py-2 text-meta text-[var(--color-status-error)]" role="status">
                  {catalog.error}
                </div>
              ) : null}
              {!catalog.loading && !catalog.error && catalog.orderedModels.length === 0 ? (
                <div
                  className="px-3 py-2 text-meta text-[var(--color-text-secondary)]"
                  role="status"
                >
                  {query.trim() ? "No matching models" : "No models"}
                </div>
              ) : null}
              {!catalog.loading &&
                !catalog.error &&
                catalog.orderedModels.map((option) => {
                  const favorite = catalog.isFavorite(option);
                  const selected = model.value === option.id;
                  const tag =
                    (model.carry?.agent === agent && model.carry.model === option.id) ||
                    model.lastUsedModel === option.id
                      ? "Last used"
                      : option.id === model.spawnDefaults.model ||
                          (model.spawnDefaults.model === null && option.isDefault)
                        ? "Default"
                        : null;
                  const favoriteLabel = `${favorite ? "Remove favorite" : "Add favorite"} ${option.label}`;
                  return (
                    <div
                      className={cn(MODEL_ROW, selected && "bg-[var(--color-hover-overlay)]")}
                      key={option.id}
                      role="group"
                    >
                      <button
                        aria-checked={favorite}
                        aria-label={favoriteLabel}
                        className={cn(
                          ICON_BUTTON_CLASS,
                          "min-h-11 w-11 border-transparent sm:min-h-7.5 sm:w-8 sm:pointer-coarse:min-h-10 sm:pointer-coarse:w-10",
                          favorite
                            ? "text-[var(--color-status-attention)]"
                            : "text-[var(--color-text-secondary)] sm:opacity-0 sm:focus:opacity-100 sm:group-hover:opacity-100 sm:pointer-coarse:opacity-100",
                        )}
                        disabled={submitting}
                        onClick={() => catalog.toggleFavorite(option)}
                        role="menuitemcheckbox"
                        title={favoriteLabel}
                        type="button"
                      >
                        <FavoriteIcon active={favorite} />
                      </button>
                      <button
                        aria-checked={selected}
                        className={cn(
                          "flex min-w-0 items-center gap-2 py-1.5 pr-3 text-left disabled:opacity-50",
                          FOCUS_RING_CLASS,
                        )}
                        disabled={submitting}
                        onClick={() => (model.onPick ?? model.onChange)(option.id)}
                        role="menuitemradio"
                        type="button"
                      >
                        <span className="min-w-0 flex-1 truncate" title={option.id}>
                          {option.label}
                        </span>
                        {tag ? (
                          <span className="shrink-0 text-meta text-[var(--color-text-secondary)]">
                            {tag}
                          </span>
                        ) : null}
                        <span className="flex w-3.5 shrink-0 justify-end">
                          {selected ? <CheckIcon className="size-3" /> : null}
                        </span>
                      </button>
                    </div>
                  );
                })}
            </div>
            <div className="sticky bottom-0 shrink-0 border-t border-[var(--color-border-subtle)] bg-[var(--color-bg-base)] px-3 py-2">
              <ReasoningSelect {...reasoningProps} variant="strip" />
            </div>
          </>
        )}
      </SpawnPanel>
    </>
  );
}
