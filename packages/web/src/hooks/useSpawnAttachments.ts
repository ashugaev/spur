"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  fileAttachmentsFromFiles,
  mergeAttachmentsWithinLimit,
  type FileAttachment,
} from "@/lib/file-attachments";
import { errorMessage } from "@/lib/json-payload";

interface AttachmentReads {
  pending: number;
  attachments: FileAttachment[];
}

export function useSpawnAttachments(onError: (message: string | null) => void) {
  const readsRef = useRef<AttachmentReads>({ pending: 0, attachments: [] });
  const [attachments, setAttachments] = useState<FileAttachment[]>([]);
  const [reading, setReading] = useState(false);

  const reset = useCallback(() => {
    readsRef.current = { pending: 0, attachments: [] };
    setAttachments([]);
    setReading(false);
    onError(null);
  }, [onError]);

  useEffect(
    () => () => {
      readsRef.current = { pending: 0, attachments: [] };
    },
    [],
  );

  const addFiles = useCallback(
    async (files: FileList | File[] | null) => {
      if (!files?.length) return;
      const reads = readsRef.current;
      reads.pending += 1;
      setReading(true);
      onError(null);
      try {
        const entries = await fileAttachmentsFromFiles(files);
        if (reads !== readsRef.current) return;
        const merged = mergeAttachmentsWithinLimit(reads.attachments, entries);
        reads.attachments = merged.attachments;
        setAttachments(merged.attachments);
        if (merged.rejectedMessage) onError(merged.rejectedMessage);
      } catch (error) {
        if (reads === readsRef.current) onError(errorMessage(error, "Failed to read attachment"));
      } finally {
        if (reads === readsRef.current) {
          reads.pending -= 1;
          setReading(reads.pending > 0);
        }
      }
    },
    [onError],
  );

  const removeAttachment = useCallback(
    (index: number) => {
      const remaining = readsRef.current.attachments.filter((_, position) => position !== index);
      readsRef.current.attachments = remaining;
      setAttachments(remaining);
      onError(null);
    },
    [onError],
  );

  const isReading = useCallback(() => readsRef.current.pending > 0, []);
  const getAttachments = useCallback(() => readsRef.current.attachments, []);

  return { attachments, reading, isReading, getAttachments, addFiles, removeAttachment, reset };
}
