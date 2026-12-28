"use client";

import type { QueryClient } from "@tanstack/react-query";
import { createContext, useContext, useSyncExternalStore } from "react";
import { sessionTags, type SessionTagTarget, type TagChange } from "@/lib/session-tags";
import type { SpurTagDefinition } from "@/lib/types";

export interface TagsContextValue {
  catalog: SpurTagDefinition[];
  catalogStatus?: "pending" | "error" | "success";
  reloadCatalog?: () => void;
  isPending: (session: SessionTagTarget) => boolean;
  applyTags: (session: SessionTagTarget, change: TagChange) => void;
}

const defaultValue: TagsContextValue = {
  catalog: [],
  isPending: () => false,
  applyTags: () => {},
};

export const TagsContext = createContext<TagsContextValue>(defaultValue);

export function useTags(): TagsContextValue {
  return useContext(TagsContext);
}

export function useSessionTags(client: QueryClient) {
  const controller = sessionTags(client);
  const version = useSyncExternalStore(
    controller.subscribe,
    controller.snapshot,
    controller.snapshot,
  );
  return [controller, version] as const;
}
