export type SendOutcome =
  | { kind: "queued"; reason?: "interrupt_guard" | "no_interrupt" }
  | { kind: "sent"; interrupted: boolean; confirmed?: boolean }
  | { kind: "unknown" };

export function isInputConfirmationUnknown(session: {
  submitUnconfirmedAt?: string;
  submitInputUnknown?: true;
  submitFailedMessage?: { message: string; at: string };
  queuedMessageTyped?: { message: string; typedAt: string };
}): boolean {
  return (
    session.submitInputUnknown === true ||
    (session.submitUnconfirmedAt !== undefined &&
      session.submitFailedMessage !== undefined &&
      session.queuedMessageTyped === undefined)
  );
}

export function readSendOutcome(payload: unknown): SendOutcome | undefined {
  if (typeof payload !== "object" || payload === null || !("sendOutcome" in payload)) return;
  const value = payload.sendOutcome;
  if (typeof value !== "object" || value === null || !("kind" in value)) return;
  if (value.kind === "unknown") return { kind: "unknown" };
  if (value.kind === "queued") {
    const reason = "reason" in value ? value.reason : undefined;
    if (reason === undefined) return { kind: "queued" };
    if (reason === "interrupt_guard" || reason === "no_interrupt")
      return { kind: "queued", reason };
  }
  if (value.kind === "sent" && "interrupted" in value && typeof value.interrupted === "boolean") {
    const confirmed = "confirmed" in value ? value.confirmed : undefined;
    if (confirmed === undefined || typeof confirmed === "boolean")
      return {
        kind: "sent",
        interrupted: value.interrupted,
        ...(confirmed === undefined ? {} : { confirmed }),
      };
  }
}
