import type { AppConfig, SessionRecord, SpawnTriggerConfig } from "./types.js";

type TriggerPolicyRecord = Pick<SessionRecord, "project" | "triggerBirthKey" | "allowedTriggers">;

export function triggerSpawnIdentity(
  session: TriggerPolicyRecord,
): { sourceId: string; triggerId: string } | undefined {
  const key = session.triggerBirthKey;
  if (!key?.startsWith("[")) return undefined;
  const separator = key.lastIndexOf(":");
  const index = key.slice(separator + 1);
  if (!/^(0|[1-9]\d*)$/.test(index) || !Number.isSafeInteger(Number(index))) return undefined;
  let tuple: unknown;
  try {
    tuple = JSON.parse(key.slice(0, separator));
  } catch {
    return undefined;
  }
  if (!Array.isArray(tuple) || tuple.length !== 4) return undefined;
  const [project, sourceId, triggerId, occurrenceId]: unknown[] = tuple;
  if (
    project !== session.project ||
    typeof sourceId !== "string" ||
    typeof triggerId !== "string" ||
    typeof occurrenceId !== "string"
  )
    return undefined;
  return { sourceId, triggerId };
}

function configuredSpawn(
  config: AppConfig | undefined,
  session: TriggerPolicyRecord,
  identity = triggerSpawnIdentity(session),
): SpawnTriggerConfig | undefined {
  if (!config || !identity || !Object.hasOwn(config.projects, session.project)) return;
  const triggers = config.projects[session.project]?.triggers;
  if (!triggers || !Object.hasOwn(triggers, identity.triggerId)) return;
  const trigger = triggers[identity.triggerId];
  if (trigger && "spawn" in trigger && trigger.source === identity.sourceId) return trigger;
}

export function effectiveAllowedTriggers(
  config: AppConfig | undefined,
  session: TriggerPolicyRecord,
): string[] | undefined {
  const trigger = configuredSpawn(config, session);
  return trigger ? trigger.spawn.allowedTriggers : session.allowedTriggers;
}
