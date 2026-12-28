"use client";

import { useSearchParams } from "next/navigation";
import { SessionLoading } from "@/components/SessionLoading";
import styles from "@/components/SessionHeader.module.css";

export default function Loading() {
  const projectId = useSearchParams().get("project")?.trim();
  return (
    <main data-session-page className={`${styles.sessionPage} mx-auto flex min-h-dvh w-full flex-col py-4`}>
      <SessionLoading projectId={projectId} />
    </main>
  );
}
