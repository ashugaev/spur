"use client";

import { useId, useState, type KeyboardEvent } from "react";
import { FavoriteIcon } from "@/components/icons/FavoriteIcon";
import { Skeleton } from "@/components/Skeleton";
import { ICON_BUTTON_CLASS, INPUT_CLASS } from "@/design/classes";
import { useAnchoredMenu } from "@/hooks/useAnchoredMenu";
import { useFavorites } from "@/hooks/useFavorites";
import { useSlashSuggestions } from "@/hooks/useSlashSuggestions";
import { cn } from "@/lib/cn";
import type { AgentSuggestionEntry } from "@/lib/types";

interface SlashSuggestionsProps {
  buttonClassName?: string;
  endpoint: string | null;
  emptyLabel?: string;
  onSelect: (entry: AgentSuggestionEntry) => void;
}

const FAVORITES_STORAGE_KEY = "spur:slash-suggestion-favorites";

function favoriteKeyForEntry(entry: AgentSuggestionEntry): string {
  return [entry.kind, entry.source, entry.id].join(":");
}

function useSuggestionSections(endpoint: string | null, open: boolean, query: string) {
  const favorites = useFavorites(FAVORITES_STORAGE_KEY);
  const { data: suggestions, error, loading } = useSlashSuggestions({ endpoint, enabled: open });

  const isFavorite = (item: AgentSuggestionEntry) => favorites.has(favoriteKeyForEntry(item));
  const needle = query.trim().toLowerCase();
  const matchesQuery = (item: AgentSuggestionEntry) =>
    needle === "" ||
    item.label.toLowerCase().includes(needle) ||
    item.detail.toLowerCase().includes(needle) ||
    item.id.toLowerCase().includes(needle);
  const baseSections = [
    { label: "Commands", items: (suggestions?.commands ?? []).filter(matchesQuery) },
    { label: "Skills", items: (suggestions?.skills ?? []).filter(matchesQuery) },
    { label: "Agents", items: (suggestions?.agents ?? []).filter(matchesQuery) },
  ];
  const favoriteItems = baseSections.flatMap((section) => section.items.filter(isFavorite));
  const sections = [
    { label: "Favorites", items: favoriteItems },
    ...baseSections
      .map((section) => ({
        ...section,
        items: section.items.filter((item) => !isFavorite(item)),
      }))
      .filter((section) => section.items.length > 0),
  ].filter((section) => section.items.length > 0);

  return { sections, favorites, suggestions, error, loading };
}

export function SlashSuggestions({
  buttonClassName,
  endpoint,
  emptyLabel = "No slash suggestions",
  onSelect,
}: SlashSuggestionsProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const { sections, favorites, suggestions, error, loading } = useSuggestionSections(
    endpoint,
    open,
    query,
  );

  const { containerRef, buttonRef, menuRef, menuStyle } = useAnchoredMenu({
    open,
    onClose: () => setOpen(false),
    contentDeps: [loading, error, suggestions, favorites.keys, query],
  });

  return (
    <div className="relative" ref={containerRef}>
      <button
        aria-label="Slash"
        aria-expanded={open}
        aria-haspopup="menu"
        ref={buttonRef}
        className={cn(
          "border border-[var(--color-border-strong)] px-3 py-1.5 font-bold uppercase text-[var(--color-text-primary)] transition hover:bg-[var(--color-hover-overlay)]",
          buttonClassName,
        )}
        onClick={() => setOpen((current) => !current)}
        type="button"
      >
        /
      </button>
      {open ? (
        <div
          aria-label="Slash suggestions"
          className="fixed z-20 flex max-h-80 w-max min-w-[min(20rem,calc(100vw-1rem))] max-w-[calc(100vw-1rem)] flex-col overflow-hidden border border-[var(--color-border-strong)] bg-[var(--color-bg-base)] p-1 shadow-overlay"
          ref={menuRef}
          role="menu"
          style={menuStyle}
        >
          <input
            aria-label="Search commands"
            autoFocus
            className={cn(INPUT_CLASS, "m-1")}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search commands"
            type="text"
            value={query}
          />
          <div className="flex flex-col overflow-y-auto overflow-x-hidden">
            {loading ? (
              <div className="px-2 py-2">
                <Skeleton className="h-4 w-36" label="Loading suggestions" />
              </div>
            ) : error ? (
              <div className="px-2 py-2 text-label uppercase tracking-label text-[var(--color-status-error)]">
                {error}
              </div>
            ) : sections.length === 0 ? (
              <div className="px-2 py-2 text-label uppercase tracking-label text-[var(--color-text-tertiary)]">
                {emptyLabel}
              </div>
            ) : (
              sections.map((section) => (
                <div key={section.label}>
                  <div className="border-b border-[var(--color-border-subtle)] px-2 py-1.5 text-label font-bold uppercase tracking-label text-[var(--color-text-tertiary)]">
                    {section.label}
                  </div>
                  {section.items.map((item) => {
                    const favoriteKey = favoriteKeyForEntry(item);
                    const favorite = favorites.has(favoriteKey);
                    return (
                      <div
                        className="grid w-full grid-cols-[auto_minmax(0,1fr)_auto] gap-x-2 border-b border-[var(--color-border-subtle)] last:border-b-0 hover:bg-[var(--color-hover-overlay)]"
                        key={favoriteKey}
                      >
                        <button
                          aria-label={`${favorite ? "Remove favorite" : "Add favorite"} ${item.label}`}
                          aria-pressed={favorite}
                          className={cn(
                            "self-start px-2 py-2 transition",
                            favorite
                              ? "text-[var(--color-status-attention)] hover:text-[var(--color-status-attention)]"
                              : "text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)]",
                          )}
                          onClick={(event) => {
                            event.stopPropagation();
                            favorites.toggle(favoriteKey);
                          }}
                          title={`${favorite ? "Remove favorite" : "Add favorite"} ${item.label}`}
                          type="button"
                        >
                          <FavoriteIcon active={favorite} />
                        </button>
                        <button
                          className="min-w-0 py-2 text-left transition"
                          onClick={() => {
                            onSelect(item);
                            setOpen(false);
                          }}
                          role="menuitem"
                          type="button"
                        >
                          <span
                            className="block truncate font-bold text-[var(--color-text-primary)]"
                            title={item.label}
                          >
                            {item.label}
                          </span>
                          <span
                            className="block truncate text-label text-[var(--color-text-secondary)]"
                            title={item.detail}
                          >
                            {item.detail}
                          </span>
                        </button>
                        <span
                          className="max-w-24 truncate px-2 py-2 text-label uppercase tracking-meta text-[var(--color-text-tertiary)]"
                          title={item.source}
                        >
                          {item.source}
                        </span>
                      </div>
                    );
                  })}
                </div>
              ))
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function useTypedSlashSuggestions({
  endpoint,
  open,
  query,
  onSelect,
  onClose,
}: {
  endpoint: string | null;
  open: boolean;
  query: string;
  onSelect: (entry: AgentSuggestionEntry) => void;
  onClose: () => void;
}) {
  const listId = useId();
  const { sections, favorites, error, loading } = useSuggestionSections(endpoint, open, query);
  const commands = loading || error ? [] : sections.flatMap((section) => section.items);
  const [active, setActive] = useState<{ key: string; query: string } | null>(null);
  const activeKey = active?.query === query ? active.key : null;
  const activeIndex = Math.max(
    0,
    commands.findIndex((entry) => favoriteKeyForEntry(entry) === activeKey),
  );
  const activeCommand = commands[activeIndex];
  const optionId = (entry: AgentSuggestionEntry) =>
    `${listId}-${encodeURIComponent(favoriteKeyForEntry(entry))}`;
  const activate = (entry: AgentSuggestionEntry) =>
    setActive({ key: favoriteKeyForEntry(entry), query });
  const dismiss = () => {
    setActive(null);
    onClose();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!open || event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      dismiss();
      return;
    }
    if (!activeCommand || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.altKey) {
      if (event.key.toLowerCase() === "f") {
        event.preventDefault();
        activate(activeCommand);
        favorites.toggle(favoriteKeyForEntry(activeCommand));
      }
      return;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      event.preventDefault();
      onSelect(activeCommand);
      setActive(null);
      return;
    }
    let nextIndex: number;
    switch (event.key) {
      case "Home":
        nextIndex = 0;
        break;
      case "End":
        nextIndex = commands.length - 1;
        break;
      case "ArrowDown":
        nextIndex = (activeIndex + 1) % commands.length;
        break;
      case "ArrowUp":
        nextIndex = (activeIndex - 1 + commands.length) % commands.length;
        break;
      default:
        return;
    }
    event.preventDefault();
    const next = commands[nextIndex];
    activate(next);
    document.getElementById(optionId(next))?.scrollIntoView?.({ block: "nearest" });
  };

  return {
    onKeyDown,
    listId,
    activeId: open && activeCommand ? optionId(activeCommand) : undefined,
    list: open ? (
      <>
        <div
          aria-label="Slash suggestions"
          className="min-h-0 overflow-y-auto"
          id={listId}
          role="listbox"
        >
          {loading ? (
            <div className="px-2 py-2">
              <Skeleton className="h-4 w-36" label="Loading suggestions" />
            </div>
          ) : error || sections.length === 0 ? (
            <div
              className="px-2 py-2 text-label uppercase tracking-label text-[var(--color-text-tertiary)]"
              role="status"
            >
              {error ?? "No slash suggestions"}
            </div>
          ) : (
            sections.map((section) => (
              <div aria-label={section.label} key={section.label} role="group">
                <div className="px-2 pb-0.5 pt-1.5 text-label font-bold uppercase tracking-label text-[var(--color-text-tertiary)] max-sm:hidden">
                  {section.label}
                </div>
                {section.items.map((entry) => {
                  const key = favoriteKeyForEntry(entry);
                  const selected = activeCommand === entry;
                  const favorite = favorites.has(key);
                  const favoriteLabel = `${favorite ? "Remove favorite" : "Add favorite"} ${entry.label}`;
                  const id = optionId(entry);
                  const matchAt = query
                    ? entry.label.toLowerCase().indexOf(query.toLowerCase())
                    : -1;
                  return (
                    <div
                      aria-describedby={`${id}-detail`}
                      aria-label={entry.label}
                      aria-selected={selected}
                      className={cn(
                        "grid h-7 cursor-pointer grid-cols-[20px_fit-content(45%)_minmax(0,1fr)_auto] items-center gap-x-2 pr-2 max-sm:h-11 max-sm:grid-cols-[minmax(0,1fr)_44px_auto] max-sm:pl-2 sm:pointer-coarse:h-10 sm:pointer-coarse:grid-cols-[40px_fit-content(45%)_minmax(0,1fr)_auto]",
                        selected && "bg-[var(--color-hover-overlay)]",
                      )}
                      id={id}
                      key={key}
                      onClick={() => {
                        onSelect(entry);
                        setActive(null);
                      }}
                      onMouseDown={(event) => event.preventDefault()}
                      onPointerEnter={(event) => {
                        if (event.pointerType === "mouse") activate(entry);
                      }}
                      role="option"
                    >
                      <button
                        aria-label={favoriteLabel}
                        aria-pressed={favorite}
                        className={cn(
                          ICON_BUTTON_CLASS,
                          "h-full border-transparent max-sm:order-1",
                          !selected && "invisible",
                          favorite
                            ? "text-[var(--color-status-attention)]"
                            : "text-[var(--color-text-tertiary)]",
                        )}
                        onClick={(event) => {
                          event.stopPropagation();
                          activate(entry);
                          favorites.toggle(key);
                        }}
                        tabIndex={-1}
                        title={favoriteLabel}
                        type="button"
                      >
                        <FavoriteIcon active={favorite} />
                      </button>
                      <div className="flex min-w-0 flex-col sm:contents">
                        <strong
                          className="truncate text-[var(--color-text-primary)]"
                          title={entry.label}
                        >
                          {matchAt === -1 ? (
                            entry.label
                          ) : (
                            <>
                              {entry.label.slice(0, matchAt)}
                              <span className="underline underline-offset-2">
                                {entry.label.slice(matchAt, matchAt + query.length)}
                              </span>
                              {entry.label.slice(matchAt + query.length)}
                            </>
                          )}
                        </strong>
                        <span
                          className="truncate text-meta text-[var(--color-text-tertiary)]"
                          id={`${id}-detail`}
                          title={entry.detail}
                        >
                          {entry.detail}
                        </span>
                      </div>
                      <span className="max-sm:order-2">
                        <SuggestionSource source={entry.source} />
                      </span>
                    </div>
                  );
                })}
              </div>
            ))
          )}
        </div>
        {activeCommand ? (
          <div className="flex shrink-0 flex-wrap gap-x-3 px-2 pb-0.5 pt-1.5 text-label text-[var(--color-text-tertiary)] max-sm:hidden">
            <span>↑ ↓ Move</span>
            <span>Enter · Tab Insert</span>
            <span>Esc Dismiss</span>
            <span>Alt+F Favorite</span>
          </div>
        ) : null}
      </>
    ) : null,
  };
}

const SOURCE_PATHS: Record<AgentSuggestionEntry["source"], string> = {
  "built-in": "M12 3 4 7.5v9L12 21l8-4.5v-9zM4 7.5 12 12l8-4.5M12 12v9",
  project: "m12 4-9 4 9 4 9-4zM3 12l9 4 9-4M3 16l9 4 9-4",
  user: "M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21v-2a8 8 0 0 1 16 0v2",
  plugin: "M4 9h4a2 2 0 1 1 4 0h4v4a2 2 0 1 1 0 4v4H4v-4a2 2 0 1 0 0-4z",
  session: "M4 5h16v12H4zM8 21h8M12 17v4",
};

function SuggestionSource({ source }: { source: AgentSuggestionEntry["source"] }) {
  return (
    <svg
      aria-label={source}
      className="size-3.5 text-[var(--color-text-tertiary)]"
      fill="none"
      role="img"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.5"
      viewBox="0 0 24 24"
    >
      <title>{source}</title>
      <path d={SOURCE_PATHS[source]} />
    </svg>
  );
}
