import { escapeTelegramHtml, renderTelegramHtml } from "./telegram-markdown.js";
import type { TelegramReplyTarget, TelegramSourceConfig } from "./types.js";
import {
  TelegramReplyKeyboardRejectedError,
  TelegramReplyRateLimitError,
} from "./telegram-reply-error.js";

interface TelegramApiResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
  parameters?: {
    retry_after?: number;
  };
}

interface TelegramForumTopic {
  message_thread_id: number;
}

export interface TelegramReplySendResult {
  messageThreadId?: number;
  statusMessageIdConsumed?: boolean;
  /** Ids of every message the reply produced or edited, in send order. */
  messageIds: number[];
  /** The keyboard-bearing mutation returned a valid acceptance result. */
  keyboardAccepted?: true;
}

export class TelegramReplyPartialError extends Error {
  constructor(
    message: string,
    readonly messageIds: number[],
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** First line of every agent-authored Telegram message: `<id> — <title>`, or `<id>` alone. */
export function formatTelegramSessionLabel(id: string, title?: string): string {
  return title ? `${id} — ${title}` : id;
}

/** One inline button: `text` is what the user sees, `callbackData` what the click carries back. */
export interface TelegramInlineButton {
  text: string;
  callbackData: string;
}

interface TelegramInlineKeyboard {
  inline_keyboard: { text: string; callback_data: string }[][];
}

/** One button per row: labels are agent-authored and can be long. */
function inlineKeyboard(buttons: TelegramInlineButton[]): TelegramInlineKeyboard | undefined {
  if (buttons.length === 0) return undefined;
  return {
    inline_keyboard: buttons.map((button) => [
      { text: button.text, callback_data: button.callbackData },
    ]),
  };
}

export const TELEGRAM_MESSAGE_LIMIT = 4096;
const TELEGRAM_RETRY_DELAYS_MS = [250, 1_000] as const;
const topicDeletions = new Set<string>();

export function telegramTopicIsDeleting(
  dataDir: string,
  chatId: number,
  topicId?: number,
): boolean {
  return topicDeletions.has(JSON.stringify([dataDir, chatId, topicId]));
}

export function claimTelegramTopicDeletion(
  dataDir: string,
  chatId: number,
  topicId: number,
): (() => void) | null {
  const key = JSON.stringify([dataDir, chatId, topicId]);
  if (topicDeletions.has(key)) return null;
  topicDeletions.add(key);
  return () => {
    topicDeletions.delete(key);
  };
}

type TelegramRequestStart = (
  start: () => Promise<Response>,
  signal?: AbortSignal,
  keyboard?: true,
) => Promise<{ request: Promise<Response> } | null>;

interface TelegramTransport {
  signal?: AbortSignal;
  startRequest?: TelegramRequestStart;
  keyboardRejection?: { error?: TelegramApiError };
}

class TelegramNoticeRetired extends Error {}

async function lifecycleTransport<T>(
  task: (transport: TelegramTransport) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 35_000);
  try {
    return await task({ signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function abortable<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const aborted = (): void => reject(new Error("Telegram request timed out"));
    task.then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", aborted, { once: true });
  });
}

class TelegramApiError extends Error {
  constructor(
    readonly description: string,
    readonly status?: number,
    readonly retryAfterMs?: number,
    readonly rejected = false,
  ) {
    super(`Telegram reply failed: ${description}`);
  }
}

export function telegramCreateWasRejected(error: unknown): boolean {
  return telegramMutationWasRejected(error);
}

const CONNECT_SYSCALL_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);
const RESOLVE_SYSCALL_CODES: ReadonlySet<string> = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_NONAME",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function provenPreSendCause(cause: unknown): boolean {
  if (!isRecord(cause)) return false;
  const { code, syscall } = cause;
  return (
    (typeof code === "string" && syscall === "connect" && CONNECT_SYSCALL_CODES.has(code)) ||
    (typeof code === "string" && syscall === "getaddrinfo" && RESOLVE_SYSCALL_CODES.has(code))
  );
}

/** True only when the fetch failed in the resolve or connect phase, before any request byte was sent. */
export function telegramCreateNeverSent(error: unknown): boolean {
  if (!(error instanceof TypeError)) return false;
  const cause: unknown = error.cause;
  if (cause instanceof AggregateError) {
    return cause.errors.length > 0 && cause.errors.every(provenPreSendCause);
  }
  return provenPreSendCause(cause);
}

/** Log form: message, underlying code or message, and API status, token redacted. */
export function telegramErrorDetail(error: unknown, token: string): string {
  const message = error instanceof Error ? error.message : String(error);
  const inner = isRecord(error) ? (error.cause ?? error.error) : undefined;
  const code = isRecord(inner) ? inner.code : undefined;
  const cause =
    typeof code === "string" ? code : inner instanceof Error ? inner.message : undefined;
  const parts = [
    ...(cause ? [`cause ${cause}`] : []),
    ...(error instanceof TelegramApiError && error.status !== undefined
      ? [`status ${error.status}`]
      : []),
  ];
  const text = parts.length > 0 ? `${message} (${parts.join(", ")})` : message;
  return token ? text.split(token).join("<telegram-token>") : text;
}

function telegramMutationWasRejected(error: unknown): error is TelegramApiError {
  return (
    error instanceof TelegramApiError &&
    error.rejected &&
    error.status !== undefined &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408
  );
}

function telegramRateLimitWasRejected(error: unknown): error is TelegramApiError {
  return (
    error instanceof TelegramApiError && error.status === 429 && telegramMutationWasRejected(error)
  );
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const aborted = (): void => {
      clearTimeout(timer);
      reject(new Error("Telegram request timed out"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", aborted);
      resolve();
    }, ms);
    signal?.addEventListener("abort", aborted, { once: true });
  });
}

function retryDelay(error: unknown, attempt: number): number | null {
  if (error instanceof TelegramApiError) {
    if (error.status === 429 && error.retryAfterMs !== undefined) {
      return error.retryAfterMs;
    }
    if (error.status !== undefined && error.status >= 500) {
      return TELEGRAM_RETRY_DELAYS_MS[attempt] ?? null;
    }
    return null;
  }
  return TELEGRAM_RETRY_DELAYS_MS[attempt] ?? null;
}

async function callTelegram<T>(
  config: Pick<TelegramSourceConfig, "token">,
  method: string,
  body: Record<string, unknown> | FormData,
  options: {
    retry?: false;
    transport?: TelegramTransport | undefined;
    rejectionOnlyRetry?: true;
  } = {},
): Promise<T> {
  const lifecycleSignal = options.transport?.signal;
  const keyboard =
    !(body instanceof FormData) && body["reply_markup"] !== undefined ? true : undefined;
  const keyboardRejection = keyboard ? options.transport?.keyboardRejection : undefined;
  const retryState: { rejection?: { error: TelegramApiError; retryAt: number } } = {};
  try {
    for (let attempt = 0; ; attempt += 1) {
      const controller = lifecycleSignal ? new AbortController() : undefined;
      const timer = controller ? setTimeout(() => controller.abort(), 10_000) : undefined;
      const signal =
        controller && lifecycleSignal
          ? AbortSignal.any([controller.signal, lifecycleSignal])
          : undefined;
      try {
        signal?.throwIfAborted();
        const start = (): Promise<Response> => {
          signal?.throwIfAborted();
          delete retryState.rejection;
          if (keyboardRejection) delete keyboardRejection.error;
          const request = fetch(
            `https://api.telegram.org/bot${config.token}/${method}`,
            body instanceof FormData
              ? {
                  method: "POST",
                  body,
                  ...(signal ? { signal } : {}),
                }
              : {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(body),
                  ...(signal ? { signal } : {}),
                },
          );
          // A guarded start may abort before its request object reaches the caller.
          void request.catch(() => undefined);
          return request;
        };
        let request: Promise<Response> | undefined;
        if (options.transport?.startRequest) {
          const guarded = options.transport.startRequest(start, signal, keyboard);
          request = (await (signal ? abortable(guarded, signal) : guarded))?.request;
        } else request = start();
        if (!request) throw new TelegramNoticeRetired();
        const response = await (signal ? abortable(request, signal) : request);
        let payload: TelegramApiResponse<T> | null = null;
        try {
          const parsed = response.json();
          payload = (await (signal ? abortable(parsed, signal) : parsed)) as TelegramApiResponse<T>;
        } catch {
          signal?.throwIfAborted();
          // Use status text below.
        }
        if (response.ok && payload?.ok === true && "result" in payload) {
          return payload.result;
        }
        throw new TelegramApiError(
          payload?.description ?? response.statusText,
          response.status,
          typeof payload?.parameters?.retry_after === "number"
            ? payload.parameters.retry_after * 1_000
            : undefined,
          payload?.ok === false,
        );
      } catch (error) {
        if (keyboardRejection && telegramMutationWasRejected(error))
          keyboardRejection.error = error;
        if (
          options.rejectionOnlyRetry &&
          telegramRateLimitWasRejected(error) &&
          error.retryAfterMs !== undefined &&
          Number.isFinite(error.retryAfterMs) &&
          error.retryAfterMs >= 0
        )
          retryState.rejection = { error, retryAt: Date.now() + error.retryAfterMs };
        lifecycleSignal?.throwIfAborted();
        const delayMs =
          options.retry === false ||
          error instanceof TelegramNoticeRetired ||
          (lifecycleSignal && attempt >= 2) ||
          (options.rejectionOnlyRetry &&
            (attempt >= 2 ||
              !telegramMutationWasRejected(error) ||
              !(error instanceof TelegramApiError && error.status === 429)))
            ? null
            : retryDelay(error, attempt);
        if (lifecycleSignal && delayMs !== null && delayMs > 5_000) throw error;
        if (delayMs === null) throw error;
        await sleep(delayMs, lifecycleSignal);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
  } catch (error) {
    const rejected = retryState.rejection;
    if (rejected && error !== rejected.error)
      throw new TelegramApiError(
        rejected.error.description,
        429,
        Math.max(0, rejected.retryAt - Date.now()),
        true,
      );
    if (keyboardRejection?.error && error !== keyboardRejection.error)
      throw new TelegramReplyKeyboardRejectedError(keyboardRejection.error);
    throw error;
  }
}

/**
 * One "typing" indicator, lasting about five seconds in the chat. Fire and
 * forget: never retries, never throws. A 429 reports how long to stay quiet.
 */
export async function sendTelegramChatAction(
  config: Pick<TelegramSourceConfig, "token">,
  chatId: number,
  messageThreadId?: number,
): Promise<{ retryAfterMs?: number }> {
  try {
    await callTelegram(
      config,
      "sendChatAction",
      {
        chat_id: chatId,
        action: "typing",
        ...(messageThreadId !== undefined ? { message_thread_id: messageThreadId } : {}),
      },
      { retry: false },
    );
    return {};
  } catch (error) {
    return error instanceof TelegramApiError &&
      error.status === 429 &&
      error.retryAfterMs !== undefined
      ? { retryAfterMs: error.retryAfterMs }
      : {};
  }
}

export async function createTelegramTopic(
  config: Pick<TelegramSourceConfig, "token">,
  chatId: number,
  name: string,
): Promise<number> {
  return lifecycleTransport(async (transport) => {
    const topic = await callTelegram<TelegramForumTopic | null>(
      config,
      "createForumTopic",
      {
        chat_id: chatId,
        name,
      },
      { transport, rejectionOnlyRetry: true },
    );
    if (!topic || !Number.isInteger(topic.message_thread_id) || topic.message_thread_id <= 1) {
      throw new Error("Telegram topic creation returned no valid topic id");
    }
    return topic.message_thread_id;
  });
}

export async function editTelegramTopic(
  config: Pick<TelegramSourceConfig, "token">,
  chatId: number,
  messageThreadId: number,
  name: string,
): Promise<boolean> {
  return lifecycleTransport(async (transport) => {
    try {
      await callTelegram(
        config,
        "editForumTopic",
        {
          chat_id: chatId,
          message_thread_id: messageThreadId,
          name,
        },
        { transport },
      );
      return true;
    } catch (error) {
      // The topic already carries this name: as good as applied.
      return error instanceof TelegramApiError && error.description.includes("TOPIC_NOT_MODIFIED");
    }
  });
}

export async function deleteTelegramTopic(
  config: Pick<TelegramSourceConfig, "token">,
  chatId: number,
  messageThreadId: number,
  retry?: false,
): Promise<"deleted" | "already_absent"> {
  return lifecycleTransport(async (transport) => {
    try {
      const deleted = await callTelegram<boolean>(
        config,
        "deleteForumTopic",
        {
          chat_id: chatId,
          message_thread_id: messageThreadId,
        },
        { transport, ...(retry === false ? { retry } : {}) },
      );
      if (retry === false && deleted !== true)
        throw new Error("Telegram topic deletion outcome unknown");
      return "deleted";
    } catch (error) {
      if (
        error instanceof TelegramApiError &&
        error.status === 400 &&
        (retry !== false || error.rejected) &&
        /(?:TOPIC_DELETED|MESSAGE_THREAD_NOT_FOUND|message thread not found)/i.test(
          error.description,
        )
      )
        return "already_absent";
      throw error instanceof TelegramApiError
        ? new Error(
            error.status === 403 || /(?:RIGHT|ADMIN)/i.test(error.description)
              ? "Bot needs administrator can_delete_messages permission"
              : error.description.replaceAll(config.token, "<telegram-token>"),
          )
        : new Error("Telegram topic deletion failed or timed out");
    }
  });
}

/** One validated image to upload as a Telegram photo. */
export interface TelegramPhoto {
  name: string;
  contentType: "image/png" | "image/jpeg" | "image/webp";
  data: Uint8Array;
}

/** One photo goes as sendPhoto, two or more as one sendMediaGroup album. */
async function sendTelegramPhotos(
  config: Pick<TelegramSourceConfig, "token">,
  chatId: number,
  messageThreadId: number | undefined,
  photos: TelegramPhoto[],
  transport?: TelegramTransport,
): Promise<number[]> {
  const form = new FormData();
  form.set("chat_id", String(chatId));
  if (messageThreadId !== undefined) form.set("message_thread_id", String(messageThreadId));
  const file = (photo: TelegramPhoto): File =>
    new File([Buffer.from(photo.data)], photo.name, { type: photo.contentType });
  const messageId = (sent: unknown): number | undefined => {
    const id =
      typeof sent === "object" && sent !== null && "message_id" in sent
        ? sent.message_id
        : undefined;
    return typeof id === "number" && Number.isInteger(id) && id > 0 ? id : undefined;
  };
  const [only] = photos;
  if (only && photos.length === 1) {
    form.set("photo", file(only));
    const id = messageId(
      await callTelegram<unknown>(config, "sendPhoto", form, {
        transport,
        rejectionOnlyRetry: true,
      }),
    );
    if (id === undefined) {
      throw new Error("Telegram photo outcome unknown: no valid message id; not resent");
    }
    return [id];
  }
  form.set(
    "media",
    JSON.stringify(photos.map((_, index) => ({ type: "photo", media: `attach://p${index}` }))),
  );
  for (const [index, photo] of photos.entries()) form.set(`p${index}`, file(photo));
  const sent = await callTelegram<unknown>(config, "sendMediaGroup", form, {
    transport,
    rejectionOnlyRetry: true,
  });
  const ids = Array.isArray(sent)
    ? sent.flatMap((message: unknown) => {
        const id = messageId(message);
        return id === undefined ? [] : [id];
      })
    : [];
  if (!Array.isArray(sent) || sent.length !== photos.length || ids.length !== sent.length) {
    throw new TelegramReplyPartialError(
      `Telegram album outcome unknown: incomplete message ids (known message ids: ${ids.join(", ") || "none"}); not resent`,
      ids,
    );
  }
  return ids;
}

export async function deleteTelegramMessage(
  config: Pick<TelegramSourceConfig, "token">,
  chatId: number,
  messageId: number,
): Promise<void> {
  await lifecycleTransport((transport) =>
    callTelegram(
      config,
      "deleteMessage",
      { chat_id: chatId, message_id: messageId },
      { retry: false, transport },
    ),
  );
}

/**
 * Splits at the last newline inside the limit, else at the limit, moved back
 * one unit when it would cut a surrogate pair.
 */
function splitTelegramText(text: string, firstBodyOffset = 0): { text: string; offset: number }[] {
  const chunks: { text: string; offset: number }[] = [];
  let remaining = text;
  let offset = 0;
  while (remaining.length > TELEGRAM_MESSAGE_LIMIT) {
    const newline = remaining.lastIndexOf("\n", TELEGRAM_MESSAGE_LIMIT - 1);
    if (newline > (chunks.length === 0 ? firstBodyOffset : 0)) {
      chunks.push({ text: remaining.slice(0, newline), offset });
      remaining = remaining.slice(newline + 1);
      offset += newline + 1;
      continue;
    }
    const highSurrogate = /[\uD800-\uDBFF]/.test(remaining.charAt(TELEGRAM_MESSAGE_LIMIT - 1));
    const cut = highSurrogate ? TELEGRAM_MESSAGE_LIMIT - 1 : TELEGRAM_MESSAGE_LIMIT;
    chunks.push({ text: remaining.slice(0, cut), offset });
    remaining = remaining.slice(cut);
    offset += cut;
  }
  chunks.push({ text: remaining, offset });
  return chunks;
}

/** One outgoing message: the HTML to send, and the raw text to fall back to. */
interface OutgoingChunk {
  html: string;
  plain: string;
}

function isParseError(error: unknown): boolean {
  return (
    error instanceof TelegramApiError &&
    telegramMutationWasRejected(error) &&
    error.status === 400 &&
    error.description.toLowerCase().includes("can't parse entities")
  );
}

function isNotModifiedError(error: unknown): boolean {
  return (
    error instanceof TelegramApiError &&
    telegramMutationWasRejected(error) &&
    error.status === 400 &&
    error.description.toLowerCase().includes("message is not modified")
  );
}

async function sendPlainTelegramMessage(
  config: Pick<TelegramSourceConfig, "token">,
  chatId: number,
  text: string,
  messageThreadId?: number,
  replyMarkup?: TelegramInlineKeyboard,
  parseMode?: "HTML",
  transport?: TelegramTransport,
): Promise<number | undefined> {
  const sent = await callTelegram<{ message_id?: unknown } | undefined>(
    config,
    "sendMessage",
    {
      chat_id: chatId,
      text,
      ...(parseMode ? { parse_mode: parseMode } : {}),
      ...(messageThreadId !== undefined ? { message_thread_id: messageThreadId } : {}),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    },
    { transport, rejectionOnlyRetry: true },
  );
  if (!Number.isInteger(sent?.message_id) || (sent?.message_id as number) <= 0) {
    throw new Error("Telegram message outcome unknown: no valid message id; not resent");
  }
  return sent?.message_id as number;
}

/** Sends the HTML form; a parse rejection resends the raw text once. */
async function sendTelegramMessage(
  config: Pick<TelegramSourceConfig, "token">,
  chatId: number,
  chunk: OutgoingChunk,
  messageThreadId?: number,
  replyMarkup?: TelegramInlineKeyboard,
  transport?: TelegramTransport,
): Promise<number | undefined> {
  try {
    return await sendPlainTelegramMessage(
      config,
      chatId,
      chunk.html,
      messageThreadId,
      replyMarkup,
      "HTML",
      transport,
    );
  } catch (error) {
    if (!isParseError(error)) throw error;
    return sendPlainTelegramMessage(
      config,
      chatId,
      chunk.plain,
      messageThreadId,
      replyMarkup,
      undefined,
      transport,
    );
  }
}

/** Edits with the HTML form; a parse rejection retries the edit once as raw text. */
async function editTelegramMessage(
  config: Pick<TelegramSourceConfig, "token">,
  chatId: number,
  messageId: number,
  chunk: OutgoingChunk,
  replyMarkup?: TelegramInlineKeyboard,
  transport?: TelegramTransport,
): Promise<void> {
  const edit = async (text: string, parseMode?: "HTML"): Promise<void> => {
    const result = await callTelegram<true | { message_id?: unknown } | null>(
      config,
      "editMessageText",
      {
        chat_id: chatId,
        message_id: messageId,
        text,
        ...(parseMode ? { parse_mode: parseMode } : {}),
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      },
      { transport, rejectionOnlyRetry: true },
    );
    if (result !== true && result?.message_id !== messageId) {
      throw new Error("Telegram edit outcome unknown: no valid result; not resent");
    }
  };
  try {
    await edit(chunk.html, "HTML");
  } catch (error) {
    if (!isParseError(error)) throw error;
    await edit(chunk.plain);
  }
}

interface TelegramReplyOptions {
  buttons?: TelegramInlineButton[];
  sessionLabel?: string;
  lifecycle?: boolean;
  images?: TelegramPhoto[];
  startRequest?: TelegramRequestStart;
  /** Send the body as escaped text: no Markdown rendering of the content. */
  plainText?: true;
}

export async function sendTelegramReply(
  config: Pick<TelegramSourceConfig, "token">,
  target: Pick<TelegramReplyTarget, "chatId" | "messageThreadId" | "statusMessageId">,
  text: string,
  options: TelegramReplyOptions = {},
): Promise<TelegramReplySendResult> {
  try {
    return await (options.lifecycle
      ? lifecycleTransport((transport) =>
          sendTelegramReplyWithTransport(config, target, text, options, {
            ...transport,
            ...(options.startRequest ? { startRequest: options.startRequest } : {}),
          }),
        )
      : sendTelegramReplyWithTransport(
          config,
          target,
          text,
          options,
          options.startRequest ? { startRequest: options.startRequest } : undefined,
        ));
  } catch (error) {
    // Accepted earlier chunks/photos become PartialError below. A raw 429
    // reaches here only after definite rejections with no accepted mutation.
    const rejection = error instanceof TelegramReplyKeyboardRejectedError ? error.cause : error;
    if (
      telegramRateLimitWasRejected(rejection) &&
      rejection.retryAfterMs !== undefined &&
      Number.isFinite(rejection.retryAfterMs) &&
      rejection.retryAfterMs >= 0
    )
      throw new TelegramReplyRateLimitError(rejection.retryAfterMs, rejection);
    throw error;
  }
}

async function sendTelegramReplyWithTransport(
  config: Pick<TelegramSourceConfig, "token">,
  target: Pick<TelegramReplyTarget, "chatId" | "messageThreadId" | "statusMessageId">,
  text: string,
  options: TelegramReplyOptions,
  transport?: TelegramTransport,
): Promise<TelegramReplySendResult> {
  transport = { ...transport, keyboardRejection: {} };
  const messageThreadId = target.messageThreadId;
  const label =
    target.chatId < 0 && messageThreadId !== undefined ? "" : (options.sessionLabel ?? "");
  const prefix = label ? `${label}\n\n` : "";
  const body = label ? text.replace(/^(?:\r?\n)+/u, "") : text;
  const rawChunks = splitTelegramText(prefix + body, prefix.length);
  const labelLength = (offset: number, plain: string): number =>
    Math.max(0, Math.min(label.length - offset, plain.length));
  const bodies = rawChunks.map(({ text: plain, offset }) =>
    plain.slice(labelLength(offset, plain)),
  );
  const htmlChunks = options.plainText
    ? bodies.map(escapeTelegramHtml)
    : renderTelegramHtml(bodies);
  const chunks: OutgoingChunk[] = rawChunks.map(({ text: plain, offset }, index) => {
    const length = labelLength(offset, plain);
    const signature = length ? `<b>${escapeTelegramHtml(plain.slice(0, length))}</b>` : "";
    return { plain, html: signature + (htmlChunks[index] as string) };
  });
  const firstChunk = chunks[0] ?? { plain: "", html: "" };
  // The keyboard rides the last chunk, so the buttons sit under the full message.
  const keyboard = inlineKeyboard(options.buttons ?? []);
  const chunkMarkup = (index: number): TelegramInlineKeyboard | undefined =>
    index === chunks.length - 1 ? keyboard : undefined;
  const firstChunkMarkup = chunkMarkup(0);
  let currentMarkup: TelegramInlineKeyboard | undefined;
  const messageIds: number[] = [];
  let keyboardAccepted = false;
  const replyResult = (): TelegramReplySendResult => ({
    messageIds,
    ...(keyboardAccepted ? { keyboardAccepted: true } : {}),
  });
  const collect = (id: number | undefined): void => {
    if (id !== undefined) messageIds.push(id);
  };
  const images = options.images ?? [];
  const settlePlaceholder = async (): Promise<TelegramReplySendResult> => {
    if (target.statusMessageId === undefined) return replyResult();
    // A leftover placeholder never fails a delivered reply.
    await deleteTelegramMessage(config, target.chatId, target.statusMessageId).catch(() => {});
    return { ...replyResult(), statusMessageIdConsumed: true };
  };
  const keyboardFailure = (error: unknown): unknown =>
    !keyboardAccepted && currentMarkup && telegramMutationWasRejected(error)
      ? new TelegramReplyKeyboardRejectedError(error)
      : error;
  const partialFailure = (error: unknown): Error => {
    const cause = error instanceof Error ? error.message : String(error);
    return new TelegramReplyPartialError(
      `Telegram reply failed after ${images.length} photo(s) were sent (message ids: ${messageIds.join(", ")}); later text may have been accepted; nothing resent: ${cause}`,
      messageIds,
      {
        cause: keyboardFailure(error),
      },
    );
  };
  if (target.statusMessageId !== undefined && images.length === 0) {
    let placeholderEdited = false;
    currentMarkup = firstChunkMarkup;
    try {
      await editTelegramMessage(
        config,
        target.chatId,
        target.statusMessageId,
        firstChunk,
        firstChunkMarkup,
        transport,
      );
      messageIds.push(target.statusMessageId);
      placeholderEdited = true;
      keyboardAccepted = firstChunkMarkup !== undefined;
    } catch (error) {
      if (error instanceof TelegramNoticeRetired) return settlePlaceholder();
      if (isNotModifiedError(error)) {
        messageIds.push(target.statusMessageId);
        placeholderEdited = true;
        keyboardAccepted = firstChunkMarkup !== undefined;
      } else {
        if (!telegramMutationWasRejected(error)) throw error;
        if (error instanceof TelegramApiError && error.status === 429) throw keyboardFailure(error);
        // The edit failed for good: send new, as plain text (no second HTML attempt).
        try {
          collect(
            await sendPlainTelegramMessage(
              config,
              target.chatId,
              firstChunk.plain,
              target.messageThreadId,
              firstChunkMarkup,
              undefined,
              transport,
            ),
          );
          keyboardAccepted = firstChunkMarkup !== undefined;
        } catch (fallbackError) {
          if (fallbackError instanceof TelegramNoticeRetired) return settlePlaceholder();
          throw keyboardFailure(fallbackError);
        }
      }
    }
    try {
      for (const [index, chunk] of chunks.slice(1).entries()) {
        currentMarkup = chunkMarkup(index + 1);
        collect(
          await sendTelegramMessage(
            config,
            target.chatId,
            chunk,
            target.messageThreadId,
            currentMarkup,
            transport,
          ),
        );
        if (currentMarkup) keyboardAccepted = true;
      }
    } catch (error) {
      if (error instanceof TelegramNoticeRetired)
        return placeholderEdited
          ? { ...replyResult(), statusMessageIdConsumed: true }
          : settlePlaceholder();
      throw partialFailure(error);
    }
    return { ...replyResult(), statusMessageIdConsumed: true };
  }

  // Photos go first, the text below them in the same thread. A placeholder
  // would stay above the photos, so it is deleted after the text, not edited.
  if (images.length > 0) {
    try {
      messageIds.push(
        ...(await sendTelegramPhotos(config, target.chatId, messageThreadId, images, transport)),
      );
    } catch (error) {
      if (error instanceof TelegramNoticeRetired) return settlePlaceholder();
      throw error;
    }
  }
  try {
    for (const [index, chunk] of chunks.entries()) {
      currentMarkup = chunkMarkup(index);
      collect(
        await sendTelegramMessage(
          config,
          target.chatId,
          chunk,
          messageThreadId,
          currentMarkup,
          transport,
        ),
      );
      if (currentMarkup) keyboardAccepted = true;
    }
  } catch (error) {
    if (error instanceof TelegramNoticeRetired) return settlePlaceholder();
    if (images.length === 0 && messageIds.length === 0) throw keyboardFailure(error);
    throw partialFailure(error);
  }
  if (target.statusMessageId !== undefined) return settlePlaceholder();
  return messageThreadId !== undefined ? { ...replyResult(), messageThreadId } : replyResult();
}
