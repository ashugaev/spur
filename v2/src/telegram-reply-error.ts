export class TelegramReplyRateLimitError extends Error {
  constructor(
    readonly retryAfterMs: number,
    cause: Error,
  ) {
    super(cause.message, { cause });
  }
}

export class TelegramReplyKeyboardRejectedError extends Error {
  constructor(cause: Error) {
    super(cause.message, { cause });
  }
}
