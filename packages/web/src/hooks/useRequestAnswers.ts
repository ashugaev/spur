import { useSyncExternalStore } from "react";
import { requestAnswers } from "@/lib/request-answers";

export function useRequestAnswers() {
  return useSyncExternalStore(requestAnswers.subscribe, requestAnswers.snapshot, () => 0);
}
