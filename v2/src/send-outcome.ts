import type { SendOutcome } from "./types.js";

export function isInputConfirmationUnknown(session: {
  submitUnconfirmedAt?: string;
  submitFailedMessage?: { message: string; at: string };
  queuedMessageTyped?: { message: string; typedAt: string };
}): boolean {
  return (
    session.submitUnconfirmedAt !== undefined &&
    session.submitFailedMessage !== undefined &&
    session.queuedMessageTyped === undefined
  );
}

export function readSendOutcome(value: unknown): SendOutcome | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  if (!("kind" in value)) return undefined;
  if (value.kind === "unknown") return { kind: "unknown" };
  if (value.kind === "queued") {
    const reason = "reason" in value ? value.reason : undefined;
    if (reason === undefined) return { kind: "queued" };
    if (reason === "interrupt_guard" || reason === "no_interrupt")
      return { kind: "queued", reason };
  }
  if (value.kind === "sent" && "interrupted" in value && typeof value.interrupted === "boolean") {
    const confirmed = "confirmed" in value ? value.confirmed : undefined;
    if (confirmed !== undefined && typeof confirmed !== "boolean") return undefined;
    return {
      kind: "sent",
      interrupted: value.interrupted,
      ...(confirmed === undefined ? {} : { confirmed }),
    };
  }
  return undefined;
}

export function sendErrorOutcome(error: unknown): SendOutcome | undefined {
  return typeof error === "object" && error !== null && "sendOutcome" in error
    ? readSendOutcome(error.sendOutcome)
    : undefined;
}

// Preserve specialized error classes/status/payloads while carrying send evidence.
export function withSendOutcome(
  error: unknown,
  sendOutcome: SendOutcome,
): Error & { sendOutcome: SendOutcome } {
  const failure = error instanceof Error ? error : new Error(String(error));
  return Object.assign(failure, { sendOutcome: sendErrorOutcome(failure) ?? sendOutcome });
}
