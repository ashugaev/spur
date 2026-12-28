"use client";

import { useSearchParams } from "next/navigation";
import { SessionLoading } from "@/components/SessionLoading";
import styles from "@/components/SessionHeader.module.css";

export default function Loading() {
  const projectId = useSearchParams().get("project")?.trim();
  return (
    <main
      data-session-page
      className={`${styles.sessionPage} mx-auto flex w-full flex-col py-4 min-[744px]:min-h-[calc(100dvh-1.5rem)]`}
    >
      <SessionLoading projectId={projectId} />
    </main>
  );
}
