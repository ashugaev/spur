export class TelegramReplyRateLimitError extends Error {
  constructor(
    readonly retryAfterMs: number,
    cause: Error,
  ) {
    super(cause.message, { cause });
  }
}
