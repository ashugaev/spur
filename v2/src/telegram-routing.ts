import type { AppConfig, TelegramSourceConfig, TelegramSpawnOrigin } from "./types.js";

export type ConfiguredTelegramDestination = TelegramSpawnOrigin & {
  source: TelegramSourceConfig;
};

export class TelegramDefaultSourceError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = "TelegramDefaultSourceError";
  }
}

export type TelegramDefaultSelection =
  | { kind: "selected"; destination: ConfiguredTelegramDestination }
  | { kind: "disabled" }
  | { kind: "unavailable"; message: string };

function destination(
  config: AppConfig,
  projectId: string,
  sourceId: string,
): ConfiguredTelegramDestination | undefined {
  const source = config.projects[projectId]?.sources[sourceId];
  if (source?.type !== "telegram" || source.chatId === undefined || source.chatId >= 0) {
    return undefined;
  }
  return { projectId, sourceId, chatId: source.chatId, source };
}

// Registered project sources join the instance after its YAML is parsed.
export function inspectTelegramDefault(config: AppConfig): TelegramDefaultSelection {
  const selected = config.telegram?.defaultSource;
  if (selected) {
    const result = destination(config, selected.projectId, selected.sourceId);
    if (!result) {
      return {
        kind: "unavailable",
        message:
          "telegram.defaultSource must reference an existing configured Telegram forum source; check projectId and sourceId",
      };
    }
    return { kind: "selected", destination: result };
  }
  let result: ConfiguredTelegramDestination | undefined;
  for (const [projectId, project] of Object.entries(config.projects)) {
    for (const sourceId of Object.keys(project.sources)) {
      const candidate = destination(config, projectId, sourceId);
      if (!candidate) continue;
      if (result) {
        return {
          kind: "unavailable",
          message:
            "Several Telegram forum sources are configured; set telegram.defaultSource with projectId and sourceId",
        };
      }
      result = candidate;
    }
  }
  return result ? { kind: "selected", destination: result } : { kind: "disabled" };
}

export function configuredTelegramDefault(
  config: AppConfig,
): ConfiguredTelegramDestination | undefined {
  const selection = inspectTelegramDefault(config);
  if (selection.kind === "unavailable") throw new TelegramDefaultSourceError(selection.message);
  return selection.kind === "selected" ? selection.destination : undefined;
}
