import {
  SOURCE_INFO_BINDING_REJECTIONS,
  type SourceConfig,
  type SourceInfoBindingRejection,
  type SourceInfoDiagnostics,
  type TelegramReplyTarget,
} from "./types.js";

export function parseSourceInfoDiagnostics(value: unknown): SourceInfoDiagnostics {
  if (
    typeof value !== "object" ||
    value === null ||
    !("provenance" in value) ||
    (value.provenance !== "retained" &&
      value.provenance !== "configured" &&
      value.provenance !== "none") ||
    !("projectConfigured" in value) ||
    typeof value.projectConfigured !== "boolean" ||
    !("sourcePresent" in value) ||
    typeof value.sourcePresent !== "boolean" ||
    !("sourceType" in value) ||
    (value.sourceType !== "telegram" &&
      value.sourceType !== "other" &&
      value.sourceType !== "absent") ||
    !("chatIdConfigured" in value) ||
    typeof value.chatIdConfigured !== "boolean" ||
    !("forum" in value) ||
    typeof value.forum !== "boolean" ||
    !("bindingValid" in value) ||
    typeof value.bindingValid !== "boolean" ||
    !("bindingRejection" in value) ||
    !("runtime" in value) ||
    typeof value.runtime !== "object" ||
    value.runtime === null ||
    !("version" in value.runtime) ||
    typeof value.runtime.version !== "string" ||
    !("buildId" in value.runtime) ||
    typeof value.runtime.buildId !== "string"
  )
    throw new Error("Source diagnostics unavailable");
  const bindingRejection = SOURCE_INFO_BINDING_REJECTIONS.find(
    (reason) => reason === value.bindingRejection,
  );
  if (
    !bindingRejection ||
    !/^[a-f0-9]{64}$/.test(value.runtime.buildId) ||
    !/^[A-Za-z0-9.+_-]{1,128}$/.test(value.runtime.version)
  )
    throw new Error("Source diagnostics unavailable");
  return {
    provenance: value.provenance,
    projectConfigured: value.projectConfigured,
    sourcePresent: value.sourcePresent,
    sourceType: value.sourceType,
    chatIdConfigured: value.chatIdConfigured,
    forum: value.forum,
    bindingValid: value.bindingValid,
    bindingRejection,
    runtime: { version: value.runtime.version, buildId: value.runtime.buildId },
  };
}

export function sourceInfoBindingRejection(input: {
  terminal: boolean;
  target: TelegramReplyTarget | null;
  source: SourceConfig | undefined;
  topicDeleting: (target: TelegramReplyTarget) => boolean;
  bindingMatches: (target: TelegramReplyTarget) => boolean;
}): SourceInfoBindingRejection {
  const { target, source } = input;
  if (!target) return "no-retained-target";
  if (input.terminal) return "session-terminal";
  if (!source) return "source-unavailable";
  if (source.type !== "telegram") return "not-telegram";
  if (source.chatId === undefined) return "chat-unconfigured";
  if (source.chatId >= 0) return "not-forum";
  if (target.chatId !== source.chatId) return "chat-mismatch";
  if ((target.messageThreadId ?? 1) <= 1) return "topic-missing";
  if (input.topicDeleting(target)) return "topic-deleting";
  return input.bindingMatches(target) ? "none" : "binding-mismatch";
}

export function projectSourceInfoDiagnostics(input: {
  provenance: SourceInfoDiagnostics["provenance"];
  projectConfigured: boolean;
  source: SourceConfig | undefined;
  bindingRejection: SourceInfoBindingRejection;
  runtime: SourceInfoDiagnostics["runtime"];
}): SourceInfoDiagnostics {
  const { source } = input;
  const chatId = source?.type === "telegram" ? source.chatId : undefined;
  return {
    provenance: input.provenance,
    projectConfigured: input.projectConfigured,
    sourcePresent: source !== undefined,
    sourceType: source ? (source.type === "telegram" ? "telegram" : "other") : "absent",
    chatIdConfigured: chatId !== undefined,
    forum: chatId !== undefined && chatId < 0,
    bindingValid: input.bindingRejection === "none",
    bindingRejection: input.bindingRejection,
    runtime: { version: input.runtime.version, buildId: input.runtime.buildId },
  };
}
