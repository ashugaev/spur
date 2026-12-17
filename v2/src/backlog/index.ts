import { clearInterval, setInterval as startInterval } from "node:timers";
import { logSpurEvent } from "../event-log.js";
import { replaceAvailableBacklogItems } from "../metadata.js";
import type { AppConfig, BacklogConfig } from "../types.js";
import { bindBacklogReader, type BacklogReader } from "./providers.js";

interface BacklogLogger {
  info?: (message: string) => void;
  warn?: (message: string) => void;
}

interface StartConfiguredBacklogsDeps {
  config: AppConfig;
  logger?: BacklogLogger;
}

export interface BacklogGroupController {
  stop(): void;
}

interface StartedBacklog {
  stop(): void;
}

function startBacklogPoller(
  dataDir: string,
  projectId: string,
  backlogId: string,
  binding: Pick<BacklogConfig, "provider" | "intervalMs" | "runOnStart">,
  read: BacklogReader,
  logger: BacklogLogger,
): StartedBacklog {
  let stopped = false;
  let polling = false;

  const poll = async (): Promise<void> => {
    if (stopped || polling) return;
    polling = true;
    try {
      const fetchedAt = new Date().toISOString();
      const { items } = await read();
      replaceAvailableBacklogItems(
        dataDir,
        projectId,
        backlogId,
        items.map((item, index) => ({
          provider: binding.provider,
          projectId,
          backlogId,
          externalId: item.externalId,
          key: item.key,
          title: item.title,
          url: item.url,
          fetchedAt,
          position: index,
        })),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn?.(`[backlog:${projectId}/${backlogId}] poll failed: ${message}`);
      logSpurEvent(dataDir, {
        event: "source.backlog_poll.error",
        level: "error",
        projectId,
        sourceId: backlogId,
        message: `Backlog poll failed for ${projectId}/${backlogId}: ${message}`,
      });
    } finally {
      polling = false;
    }
  };

  const timer = startInterval(() => {
    void poll();
  }, binding.intervalMs);

  if (binding.runOnStart) {
    void poll();
  }

  return {
    stop(): void {
      stopped = true;
      clearInterval(timer);
    },
  };
}

export function startConfiguredBacklogs(deps: StartConfiguredBacklogsDeps): BacklogGroupController {
  const logger = deps.logger ?? {};
  const started: StartedBacklog[] = [];

  for (const [projectId, project] of Object.entries(deps.config.projects)) {
    for (const [backlogId, binding] of Object.entries(project.backlog)) {
      const read = bindBacklogReader(binding, project.sources[binding.source]);
      if (!read) continue;
      started.push(
        startBacklogPoller(deps.config.dataDir, projectId, backlogId, binding, read, logger),
      );
    }
  }

  return {
    stop(): void {
      for (const backlog of [...started].reverse()) {
        try {
          backlog.stop();
        } catch {
          // Best effort only.
        }
      }
    },
  };
}
