import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  claimTelegramTopicDeletion,
  createTelegramTopic,
  telegramCreateNeverSent,
  telegramCreateWasRejected,
  telegramErrorDetail,
  deleteTelegramTopic,
  editTelegramTopic,
  sendTelegramChatAction,
  sendTelegramReply,
  type TelegramPhoto,
  TelegramReplyPartialError,
  telegramTopicIsDeleting,
} from "../../src/telegram-source-state.js";
import {
  TelegramReplyKeyboardRejectedError,
  TelegramReplyRateLimitError,
} from "../../src/telegram-reply-error.js";
import { presentConsent, proposeConsent } from "../../src/review-interface-consent.js";

describe("terminal Telegram cleanup transport", () => {
  it.each([400, 401, 403, 429, 500])(
    "classifies only definite Telegram create rejection %s",
    async (status) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify({ ok: false, description: "fixture rejection" }), {
            status,
          }),
        ),
      );
      const failure: unknown = await createTelegramTopic(
        { token: "fixture" },
        -1001,
        "fixture",
      ).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(Error);
      expect(telegramCreateWasRejected(failure)).toBe(status < 500);
    },
  );
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("deletes the topic directly and treats only known missing topics as absent", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: true })));
    await expect(deleteTelegramTopic({ token: "secret" }, -10, 22)).resolves.toBe("deleted");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.telegram.org/botsecret/deleteForumTopic",
      expect.objectContaining({
        body: JSON.stringify({ chat_id: -10, message_thread_id: 22 }),
        signal: expect.any(AbortSignal),
      }),
    );
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ ok: false, description: "Bad Request: MESSAGE_THREAD_NOT_FOUND" }),
        { status: 400 },
      ),
    );
    await expect(deleteTelegramTopic({ token: "secret" }, -10, 22)).resolves.toBe("already_absent");
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, description: "CHAT_NOT_FOUND" }), { status: 400 }),
    );
    await expect(deleteTelegramTopic({ token: "secret" }, -10, 22)).rejects.toThrow(
      "CHAT_NOT_FOUND",
    );
  });

  it("reports deletion permission without leaking the bot token", async () => {
    vi.mocked(fetch).mockResolvedValue(
      new Response(JSON.stringify({ ok: false, description: "Forbidden" }), { status: 403 }),
    );
    await expect(deleteTelegramTopic({ token: "secret" }, -10, 22)).rejects.toThrow(
      "can_delete_messages",
    );
    vi.mocked(fetch).mockRejectedValue(
      new Error("https://api.telegram.org/botsecret/deleteForumTopic"),
    );
    vi.useFakeTimers();
    const result = deleteTelegramTopic({ token: "secret" }, -10, 22);
    const assertion = expect(result).rejects.toThrow("Telegram topic deletion failed or timed out");
    await vi.runAllTimersAsync();
    await assertion;
  });

  it("caps repeated 429 retries for deletion and General notices", async () => {
    vi.useFakeTimers();
    vi.mocked(fetch).mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            ok: false,
            description: "Too Many Requests",
            parameters: { retry_after: 1 },
          }),
          { status: 429 },
        ),
    );
    const deletion = expect(deleteTelegramTopic({ token: "secret" }, -10, 22)).rejects.toThrow();
    await vi.runAllTimersAsync();
    await deletion;
    expect(fetch).toHaveBeenCalledTimes(3);
    vi.mocked(fetch).mockClear();
    const notice = expect(
      sendTelegramReply({ token: "secret" }, { chatId: -10 }, "finished", { lifecycle: true }),
    ).rejects.toThrow();
    await vi.runAllTimersAsync();
    await notice;
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(vi.mocked(fetch).mock.calls.every(([url]) => String(url).endsWith("/sendMessage"))).toBe(
      true,
    );
  });

  it.each(["fetch", "body"])("aborts hung %s transport for lifecycle notices", async (phase) => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    vi.mocked(fetch).mockImplementation((_url, init) => {
      signals.push(init?.signal as AbortSignal);
      if (phase === "fetch") return new Promise(() => {});
      const response = new Response("{}");
      vi.spyOn(response, "json").mockImplementation(() => new Promise(() => {}));
      return Promise.resolve(response);
    });
    const result = expect(
      sendTelegramReply({ token: "secret" }, { chatId: 10 }, "finished", { lifecycle: true }),
    ).rejects.toThrow();
    await vi.runAllTimersAsync();
    await result;
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("creates topics explicitly without sending a body", async () => {
    const order: string[] = [];
    vi.mocked(fetch).mockImplementation(async (url) => {
      order.push(String(url).split("/").at(-1)!);
      return new Response(
        JSON.stringify({
          ok: true,
          result: String(url).endsWith("createForumTopic")
            ? { message_thread_id: 22 }
            : { message_id: 1 },
        }),
      );
    });
    await expect(createTelegramTopic({ token: "secret" }, -10, "agent")).resolves.toBe(22);
    expect(order).toEqual(["createForumTopic"]);
  });

  it.each(["network", "server", "malformed", "forbidden"])(
    "never retries ambiguous/rejected %s creation or sends fallback body",
    async (failure) => {
      vi.mocked(fetch).mockImplementation(async () => {
        if (failure === "network") throw new Error("connection lost");
        return new Response(
          JSON.stringify(
            failure === "malformed"
              ? { ok: true, result: {} }
              : { ok: false, description: failure },
          ),
          { status: failure === "server" ? 500 : failure === "forbidden" ? 403 : 200 },
        );
      });
      await expect(createTelegramTopic({ token: "secret" }, -10, "agent")).rejects.toThrow();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(String(vi.mocked(fetch).mock.calls[0]?.[0])).toMatch(/createForumTopic$/);
    },
  );

  it("bounds strict creation timeout and retries only definite rejected 429", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | null | undefined;
    vi.mocked(fetch).mockImplementation((_url, options) => {
      signal = options?.signal;
      return new Promise(() => {});
    });
    const timeout = expect(
      createTelegramTopic({ token: "secret" }, -10, "agent"),
    ).rejects.toThrow();
    await vi.runAllTimersAsync();
    await timeout;
    expect(signal?.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.mocked(fetch)
      .mockReset()
      .mockImplementation(
        async () =>
          new Response(JSON.stringify({ ok: false, parameters: { retry_after: 1 } }), {
            status: 429,
          }),
      );
    const limited = expect(
      createTelegramTopic({ token: "secret" }, -10, "agent"),
    ).rejects.toThrow();
    await vi.runAllTimersAsync();
    await limited;
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("claims deletion by physical destination and releases it", () => {
    const release = claimTelegramTopicDeletion("test", -10, 22);
    expect(release).not.toBeNull();
    expect(telegramTopicIsDeleting("test", -10, 22)).toBe(true);
    expect(claimTelegramTopicDeletion("test", -10, 22)).toBeNull();
    release?.();
    expect(telegramTopicIsDeleting("test", -10, 22)).toBe(false);
  });
});

describe("sendTelegramReply", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("edits the pending Telegram status message when available", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: true })));

    const result = await sendTelegramReply(
      { token: "token-123" },
      { chatId: 123, statusMessageId: 77 },
      "done",
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.telegram.org/bottoken-123/editMessageText",
      expect.objectContaining({
        body: JSON.stringify({
          chat_id: 123,
          message_id: 77,
          text: "done",
          parse_mode: "HTML",
        }),
      }),
    );
    expect(result).toEqual({ statusMessageIdConsumed: true, messageIds: [77] });
  });

  it("falls back to a fresh message when editing the pending status fails", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: false,
            description: "Bad Request: message to edit not found",
          }),
          { status: 400 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, result: { message_id: 55 } })),
      );

    const result = await sendTelegramReply(
      { token: "token-123" },
      { chatId: 123, statusMessageId: 77 },
      "done",
    );

    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "https://api.telegram.org/bottoken-123/sendMessage",
      expect.objectContaining({
        body: JSON.stringify({
          chat_id: 123,
          text: "done",
        }),
      }),
    );
    expect(result).toEqual({ statusMessageIdConsumed: true, messageIds: [55] });
  });

  it("returns the ids of every sent chunk and the edited status message", async () => {
    const fetchMock = vi.mocked(fetch);
    const okId = (id: number): Response =>
      new Response(JSON.stringify({ ok: true, result: { message_id: id } }));
    const config = { token: "token-123" };
    const long = `${"a".repeat(4096)}b`;

    fetchMock.mockResolvedValueOnce(okId(77)).mockResolvedValueOnce(okId(78));
    const edited = await sendTelegramReply(config, { chatId: 123, statusMessageId: 77 }, long);
    expect(edited.messageIds).toEqual([77, 78]);

    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: false, description: "message to edit not found" }), {
          status: 400,
        }),
      )
      .mockResolvedValueOnce(okId(90))
      .mockResolvedValueOnce(okId(91));
    const fallback = await sendTelegramReply(config, { chatId: 123, statusMessageId: 77 }, long);
    expect(fallback.messageIds).toEqual([90, 91]);

    fetchMock.mockResolvedValueOnce(okId(100)).mockResolvedValueOnce(okId(101));
    const fresh = await sendTelegramReply(config, { chatId: 123 }, long);
    expect(fresh.messageIds).toEqual([100, 101]);
  });

  it("chunks Telegram replies longer than one message", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: { message_id: 55 } })))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, result: { message_id: 56 } })),
      );
    const text = `${"a".repeat(4096)}b`;

    await sendTelegramReply({ token: "token-123" }, { chatId: 123 }, text);

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "https://api.telegram.org/bottoken-123/sendMessage",
      expect.objectContaining({
        body: JSON.stringify({
          chat_id: 123,
          text: "a".repeat(4096),
          parse_mode: "HTML",
        }),
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "https://api.telegram.org/bottoken-123/sendMessage",
      expect.objectContaining({
        body: JSON.stringify({
          chat_id: 123,
          text: "b",
          parse_mode: "HTML",
        }),
      }),
    );
  });

  it("puts the inline keyboard on the last chunk only", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: { message_id: 55 } })))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, result: { message_id: 56 } })),
      );

    await sendTelegramReply({ token: "token-123" }, { chatId: 123 }, `${"a".repeat(4096)}b`, {
      buttons: [
        { text: "Yes", callbackData: "spur_choice:t0" },
        { text: "No", callbackData: "spur_choice:t1" },
      ],
    });

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "https://api.telegram.org/bottoken-123/sendMessage",
      expect.objectContaining({
        body: JSON.stringify({ chat_id: 123, text: "a".repeat(4096), parse_mode: "HTML" }),
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "https://api.telegram.org/bottoken-123/sendMessage",
      expect.objectContaining({
        body: JSON.stringify({
          chat_id: 123,
          text: "b",
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: [
              [{ text: "Yes", callback_data: "spur_choice:t0" }],
              [{ text: "No", callback_data: "spur_choice:t1" }],
            ],
          },
        }),
      }),
    );
  });

  it("keeps the keyboard when the reply edits a pending status message", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: true })));

    await sendTelegramReply({ token: "token-123" }, { chatId: 123, statusMessageId: 77 }, "Pick", {
      buttons: [{ text: "Yes", callbackData: "spur_choice:t0" }],
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.telegram.org/bottoken-123/editMessageText",
      expect.objectContaining({
        body: JSON.stringify({
          chat_id: 123,
          message_id: 77,
          text: "Pick",
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: [[{ text: "Yes", callback_data: "spur_choice:t0" }]],
          },
        }),
      }),
    );
  });

  it("honors Telegram retry_after before retrying a rate limit", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: false,
            description: "Too Many Requests",
            parameters: { retry_after: 0 },
          }),
          { status: 429 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, result: { message_id: 55 } })),
      );

    await sendTelegramReply({ token: "token-123" }, { chatId: 123 }, "done");

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects malformed successful Telegram responses", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true })));

    await expect(
      sendTelegramReply({ token: "token-123" }, { chatId: 123 }, "done"),
    ).rejects.toThrow("Telegram reply failed");
  });

  it("sends body only to an explicitly created forum topic", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, result: { message_thread_id: 44 } })),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, result: { message_id: 55 } })),
      );

    const topicId = await createTelegramTopic({ token: "token-123" }, -1001, "🟡 api-1 codex");
    const result = await sendTelegramReply(
      { token: "token-123" },
      { chatId: -1001, messageThreadId: topicId },
      "hello",
      {
        sessionLabel: "api-1 — Task title",
      },
    );

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "https://api.telegram.org/bottoken-123/createForumTopic",
      expect.objectContaining({
        body: JSON.stringify({
          chat_id: -1001,
          name: "🟡 api-1 codex",
        }),
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "https://api.telegram.org/bottoken-123/sendMessage",
      expect.objectContaining({
        body: JSON.stringify({
          chat_id: -1001,
          text: "hello",
          parse_mode: "HTML",
          message_thread_id: 44,
        }),
      }),
    );
    expect(result).toEqual({ messageThreadId: 44, messageIds: [55] });
  });
});

describe("sendTelegramReply images", () => {
  const config = { token: "token-123" };
  const png = (name: string): TelegramPhoto => ({
    name,
    contentType: "image/png",
    data: new Uint8Array([1, 2, 3]),
  });
  const ok = (result: unknown): Response => new Response(JSON.stringify({ ok: true, result }));
  const call = (index: number): { method: string; init: RequestInit } => {
    const [url, init] = vi.mocked(fetch).mock.calls[index] as [string, RequestInit];
    return { method: url.split("/").at(-1) as string, init };
  };
  const form = (index: number): FormData => {
    const body = call(index).init.body;
    expect(body).toBeInstanceOf(FormData);
    return body as FormData;
  };
  const json = (index: number): Record<string, unknown> =>
    JSON.parse(call(index).init.body as string) as Record<string, unknown>;

  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends one image as sendPhoto into the thread, then the text below it", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(ok({ message_id: 10 }))
      .mockResolvedValueOnce(ok({ message_id: 11 }));

    const result = await sendTelegramReply(config, { chatId: -1001, messageThreadId: 7 }, "done", {
      images: [png("a.png")],
    });

    expect(call(0).method).toBe("sendPhoto");
    expect(call(0).init.headers).toBeUndefined();
    const photo = form(0);
    expect(photo.get("chat_id")).toBe("-1001");
    expect(photo.get("message_thread_id")).toBe("7");
    const file = photo.get("photo") as File;
    expect(file.name).toBe("a.png");
    expect(file.type).toBe("image/png");
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([1, 2, 3]);
    expect(call(1).method).toBe("sendMessage");
    expect(json(1)).toMatchObject({ chat_id: -1001, message_thread_id: 7, text: "done" });
    expect(result).toEqual({ messageThreadId: 7, messageIds: [10, 11] });
  });

  it("sends several images as one album, then the text with the keyboard", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(ok([{ message_id: 10 }, { message_id: 11 }, { message_id: 12 }]))
      .mockResolvedValueOnce(ok({ message_id: 13 }));

    const result = await sendTelegramReply(config, { chatId: -1001, messageThreadId: 7 }, "done", {
      images: [png("a.png"), png("b.png"), png("c.png")],
      buttons: [{ text: "Approve", callbackData: "approve" }],
    });

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(call(0).method).toBe("sendMediaGroup");
    const album = form(0);
    expect(album.get("message_thread_id")).toBe("7");
    expect(JSON.parse(album.get("media") as string)).toEqual([
      { type: "photo", media: "attach://p0" },
      { type: "photo", media: "attach://p1" },
      { type: "photo", media: "attach://p2" },
    ]);
    expect((album.get("p2") as File).name).toBe("c.png");
    expect(json(1)).toMatchObject({
      message_thread_id: 7,
      reply_markup: { inline_keyboard: [[{ text: "Approve", callback_data: "approve" }]] },
    });
    expect(result).toEqual({
      messageThreadId: 7,
      messageIds: [10, 11, 12, 13],
      keyboardAccepted: true,
    });
  });

  it("posts the photos into the target topic, same thread as the text", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(ok({ message_id: 10 }))
      .mockResolvedValueOnce(ok({ message_id: 11 }));

    const result = await sendTelegramReply(config, { chatId: -1001, messageThreadId: 44 }, "done", {
      images: [png("a.png")],
    });

    expect([0, 1].map((index) => call(index).method)).toEqual(["sendPhoto", "sendMessage"]);
    expect(form(0).get("message_thread_id")).toBe("44");
    expect(json(1)).toMatchObject({ message_thread_id: 44 });
    expect(result).toEqual({ messageThreadId: 44, messageIds: [10, 11] });
  });

  it("sends new messages below the photos and deletes the placeholder instead of editing it", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(ok({ message_id: 10 }))
      .mockResolvedValueOnce(ok({ message_id: 11 }))
      .mockResolvedValueOnce(ok(true));

    const result = await sendTelegramReply(
      config,
      { chatId: -1001, messageThreadId: 7, statusMessageId: 77 },
      "done",
      { images: [png("a.png")] },
    );

    expect([0, 1, 2].map((index) => call(index).method)).toEqual([
      "sendPhoto",
      "sendMessage",
      "deleteMessage",
    ]);
    expect(form(0).get("message_thread_id")).toBe("7");
    expect(json(1)).toMatchObject({ message_thread_id: 7, text: "done" });
    expect(json(2)).toEqual({ chat_id: -1001, message_id: 77 });
    expect(result).toEqual({ statusMessageIdConsumed: true, messageIds: [10, 11] });
  });

  it("swallows a failed placeholder delete without retrying it", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(ok({ message_id: 10 }))
      .mockResolvedValueOnce(ok({ message_id: 11 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: false, description: "Internal" }), { status: 500 }),
      );

    const result = await sendTelegramReply(
      config,
      { chatId: -1001, messageThreadId: 7, statusMessageId: 77 },
      "done",
      { images: [png("a.png")] },
    );

    expect(fetch).toHaveBeenCalledTimes(3);
    expect(result).toEqual({ statusMessageIdConsumed: true, messageIds: [10, 11] });
  });

  it("names the delivered photo count when the text fails after the album", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(ok([{ message_id: 10 }, { message_id: 11 }]))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: false, description: "Bad Request: chat not found" }), {
          status: 400,
        }),
      );

    const sent = sendTelegramReply(config, { chatId: -1001, messageThreadId: 7 }, "done", {
      images: [png("a.png"), png("b.png")],
    });
    await expect(sent).rejects.toThrow(
      "Telegram reply failed after 2 photo(s) were sent (message ids: 10, 11); later text may have been accepted; nothing resent: Telegram reply failed: Bad Request: chat not found",
    );
    await expect(sent).rejects.toBeInstanceOf(TelegramReplyPartialError);
    await expect(sent).rejects.toMatchObject({ messageIds: [10, 11] });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("sends nothing else when the photo upload fails", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, description: "Bad Request: PHOTO_INVALID" }), {
        status: 400,
      }),
    );

    await expect(
      sendTelegramReply(config, { chatId: -1001, messageThreadId: 7, statusMessageId: 77 }, "x", {
        images: [png("a.png")],
      }),
    ).rejects.toThrow("Telegram reply failed: Bad Request: PHOTO_INVALID");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("Telegram message acceptance uncertainty", () => {
  const config = { token: "synthetic-token" };
  const photo: TelegramPhoto = {
    name: "fixture.png",
    contentType: "image/png",
    data: new Uint8Array([1]),
  };

  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(["photo", "album", "chunks", "placeholder", "fallback", "plain"] as const)(
    "identifies only actual keyboard-bearing HTTP admission for %s",
    async (kind) => {
      let id = 76;
      const fetchMock = vi
        .mocked(fetch)
        .mockImplementation(async () => Response.json({ ok: true, result: { message_id: ++id } }));
      if (kind === "album")
        fetchMock.mockResolvedValueOnce(
          Response.json({ ok: true, result: [{ message_id: 11 }, { message_id: 12 }] }),
        );
      if (kind === "fallback")
        fetchMock.mockResolvedValueOnce(
          Response.json(
            { ok: false, description: "Bad Request: can't parse entities" },
            { status: 400 },
          ),
        );
      const flags: (true | undefined)[] = [];
      const result = await sendTelegramReply(
        config,
        {
          chatId: -1001,
          messageThreadId: 7,
          ...(kind === "placeholder" ? { statusMessageId: 77 } : {}),
        },
        kind === "chunks" ? "x".repeat(9000) : "Approve?",
        {
          ...(kind !== "plain" ? { buttons: [{ text: "Approve", callbackData: "approve" }] } : {}),
          ...(kind === "photo" || kind === "album"
            ? { images: kind === "album" ? [photo, photo] : [photo] }
            : {}),
          startRequest: async (start, _signal, keyboard) => {
            flags.push(keyboard);
            const request = start();
            const body = fetchMock.mock.calls.at(-1)?.[1]?.body;
            expect(keyboard).toBe(
              typeof body === "string" && body.includes('"reply_markup"') ? true : undefined,
            );
            return { request };
          },
        },
      );
      expect(flags).toEqual(
        kind === "photo" || kind === "album"
          ? [undefined, true]
          : kind === "chunks"
            ? [undefined, undefined, true]
            : kind === "fallback"
              ? [true, true]
              : kind === "plain"
                ? [undefined]
                : [true],
      );
      expect(result.keyboardAccepted).toBe(kind === "plain" ? undefined : true);
    },
  );

  const shortRateLimit = () =>
    Response.json({ ok: false, parameters: { retry_after: 1 } }, { status: 429 });

  it.each([
    ["edit", "throw"],
    ["edit", "retire"],
    ["edit", "timeout"],
    ["HTML", "throw"],
    ["HTML", "retire"],
    ["HTML", "timeout"],
    ["edit parse", "throw"],
    ["edit parse", "retire"],
    ["edit parse", "timeout"],
  ] as const)(
    "retains rejected %s keyboard when fallback guard chooses %s before HTTP",
    async (kind, fence) => {
      vi.useFakeTimers();
      let release: () => void = () => {};
      const held = new Promise<null>((resolve) => {
        release = () => resolve(null);
      });
      vi.mocked(fetch).mockResolvedValueOnce(
        Response.json(
          { ok: false, description: kind === "edit" ? "edit refused" : "can't parse entities" },
          { status: kind === "edit" ? 403 : 400 },
        ),
      );
      if (kind === "HTML") {
        vi.mocked(fetch).mockReset();
        vi.mocked(fetch)
          .mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 11 } }))
          .mockResolvedValueOnce(
            Response.json({ ok: false, description: "can't parse entities" }, { status: 400 }),
          );
      }
      let keyboards = 0;
      try {
        const observed = sendTelegramReply(
          config,
          {
            chatId: -1001,
            messageThreadId: 7,
            ...(kind === "HTML" ? {} : { statusMessageId: 77 }),
          },
          "Approve?",
          {
            lifecycle: true,
            buttons: [{ text: "Approve", callbackData: "approve" }],
            ...(kind === "HTML" ? { images: [photo] } : {}),
            startRequest: async (start, _signal, keyboard) => {
              if (keyboard && ++keyboards > 1) {
                if (fence === "throw") throw new Error("fallback authority changed");
                if (fence === "retire") return null;
                return held;
              }
              return { request: start() };
            },
          },
        ).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(11_000);
        const error = await observed;
        if (kind === "HTML") {
          expect(error).toBeInstanceOf(TelegramReplyPartialError);
          expect(error).toMatchObject({
            messageIds: [11],
            cause: expect.any(TelegramReplyKeyboardRejectedError),
          });
        } else expect(error).toBeInstanceOf(TelegramReplyKeyboardRejectedError);
        expect(error).not.toBeInstanceOf(TelegramReplyRateLimitError);
        expect(fetch).toHaveBeenCalledTimes(kind === "HTML" ? 2 : 1);
        expect(keyboards).toBe(2);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        release();
        await vi.advanceTimersByTimeAsync(0);
      }
    },
  );

  it.each(["network", "body timeout", "5xx", "malformed"] as const)(
    "clears prior parse rejection when fallback keyboard HTTP ends with %s",
    async (failure) => {
      vi.useFakeTimers();
      let release: (value: unknown) => void = () => {};
      const held = new Promise<unknown>((resolve) => {
        release = resolve;
      });
      const response = Response.json({ ok: true, result: { message_id: 12 } });
      if (failure === "body timeout") vi.spyOn(response, "json").mockReturnValue(held);
      vi.mocked(fetch)
        .mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 11 } }))
        .mockResolvedValueOnce(
          Response.json({ ok: false, description: "can't parse entities" }, { status: 400 }),
        )
        .mockImplementationOnce(async () => {
          if (failure === "network") throw new Error("fallback response lost");
          if (failure === "5xx") return Response.json({ ok: false }, { status: 503 });
          if (failure === "malformed") return Response.json({ ok: true, result: {} });
          return response;
        });
      try {
        const observed = sendTelegramReply(
          config,
          { chatId: -1001, messageThreadId: 7 },
          "Approve?",
          {
            lifecycle: true,
            images: [photo],
            buttons: [{ text: "Approve", callbackData: "approve" }],
          },
        ).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(11_000);
        const error = await observed;
        expect(error).toBeInstanceOf(TelegramReplyPartialError);
        expect(error).toMatchObject({ messageIds: [11] });
        if (!(error instanceof Error)) throw new Error("missing partial failure");
        expect(error.cause).not.toBeInstanceOf(TelegramReplyKeyboardRejectedError);
        expect(error).not.toBeInstanceOf(TelegramReplyRateLimitError);
        expect(fetch).toHaveBeenCalledTimes(3);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        release({ ok: true, result: { message_id: 12 } });
        await vi.advanceTimersByTimeAsync(0);
      }
    },
  );

  it.each(["edit", "HTML", "not modified"] as const)(
    "accepts a %s fallback keyboard after clearing its rejected predecessor",
    async (kind) => {
      vi.mocked(fetch)
        .mockResolvedValueOnce(
          Response.json({ ok: false, description: "edit refused" }, { status: 403 }),
        )
        .mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 12 } }));
      if (kind === "HTML") {
        vi.mocked(fetch).mockReset();
        vi.mocked(fetch)
          .mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 11 } }))
          .mockResolvedValueOnce(
            Response.json({ ok: false, description: "can't parse entities" }, { status: 400 }),
          )
          .mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 12 } }));
      }
      if (kind === "not modified") {
        vi.mocked(fetch).mockReset();
        vi.mocked(fetch)
          .mockResolvedValueOnce(
            Response.json({ ok: false, description: "can't parse entities" }, { status: 400 }),
          )
          .mockResolvedValueOnce(
            Response.json({ ok: false, description: "message is not modified" }, { status: 400 }),
          );
      }
      const result = await sendTelegramReply(
        config,
        {
          chatId: -1001,
          messageThreadId: 7,
          ...(kind !== "HTML" ? { statusMessageId: 77 } : {}),
        },
        "Approve?",
        {
          buttons: [{ text: "Approve", callbackData: "approve" }],
          ...(kind === "HTML" ? { images: [photo] } : {}),
        },
      );
      expect(result).toMatchObject({
        messageIds: kind === "HTML" ? [11, 12] : kind === "not modified" ? [77] : [12],
        keyboardAccepted: true,
      });
      expect(fetch).toHaveBeenCalledTimes(kind === "HTML" ? 3 : 2);
    },
  );

  it("does not reuse a rejected keyboard fact in a later reply", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      Response.json({ ok: false, description: "can't parse entities" }, { status: 400 }),
    );
    let guards = 0;
    const options = {
      lifecycle: true,
      buttons: [{ text: "Approve", callbackData: "approve" }],
      startRequest: async (start: () => Promise<Response>) => {
        if (++guards > 1) throw new Error("authority changed");
        return { request: start() };
      },
    };
    await expect(
      sendTelegramReply(config, { chatId: -1001 }, "Approve?", options),
    ).rejects.toBeInstanceOf(TelegramReplyKeyboardRejectedError);
    const error: unknown = await sendTelegramReply(
      config,
      { chatId: -1001 },
      "Approve?",
      options,
    ).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ message: "authority changed" });
    expect(error).not.toBeInstanceOf(TelegramReplyKeyboardRejectedError);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    [403, undefined, false],
    [403, undefined, true],
    [429, undefined, false],
    [429, undefined, true],
    [429, "invalid", false],
    [429, "invalid", true],
  ] as const)(
    "proves terminal keyboard rejection status %s delay %s after photo %s without retry permission",
    async (status, retryAfter, partial) => {
      vi.mocked(fetch).mockImplementation(async () =>
        Response.json(
          {
            ok: false,
            description: "keyboard refused",
            ...(retryAfter === undefined ? {} : { parameters: { retry_after: retryAfter } }),
          },
          { status },
        ),
      );
      if (partial)
        vi.mocked(fetch).mockResolvedValueOnce(
          Response.json({ ok: true, result: { message_id: 11 } }),
        );
      const error: unknown = await sendTelegramReply(
        config,
        { chatId: -1001, messageThreadId: 7 },
        "Approve?",
        {
          buttons: [{ text: "Approve", callbackData: "approve" }],
          ...(partial ? { images: [photo] } : {}),
        },
      ).catch((failure: unknown) => failure);
      expect(error).not.toBeInstanceOf(TelegramReplyRateLimitError);
      if (partial) {
        expect(error).toBeInstanceOf(TelegramReplyPartialError);
        expect(error).toMatchObject({
          messageIds: [11],
          cause: expect.any(TelegramReplyKeyboardRejectedError),
        });
      } else {
        expect(error).toBeInstanceOf(TelegramReplyKeyboardRejectedError);
        expect(error).toMatchObject({
          message: expect.stringContaining("keyboard refused"),
          cause: expect.any(Error),
        });
      }
      expect(fetch).toHaveBeenCalledTimes(partial ? 2 : 1);
    },
  );

  it.each(["403", "429", "unknown"] as const)(
    "classifies only terminal placeholder fallback keyboard outcome %s",
    async (outcome) => {
      vi.mocked(fetch)
        .mockResolvedValueOnce(
          Response.json({ ok: false, description: "edit refused" }, { status: 403 }),
        )
        .mockImplementationOnce(async () => {
          if (outcome === "unknown") throw new Error("response lost");
          return Response.json({ ok: false }, { status: Number(outcome) });
        });
      const error: unknown = await sendTelegramReply(
        config,
        { chatId: -1001, messageThreadId: 7, statusMessageId: 77 },
        "Approve?",
        { lifecycle: true, buttons: [{ text: "Approve", callbackData: "approve" }] },
      ).catch((failure: unknown) => failure);
      if (outcome === "unknown")
        expect(error).not.toBeInstanceOf(TelegramReplyKeyboardRejectedError);
      else expect(error).toBeInstanceOf(TelegramReplyKeyboardRejectedError);
      expect(error).not.toBeInstanceOf(TelegramReplyRateLimitError);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(vi.mocked(fetch).mock.calls[1]?.[1]?.body).not.toContain('"parse_mode"');
    },
  );

  it("proves a terminal first placeholder keyboard rejection without a retry deadline", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ok: false }, { status: 429 }));
    await expect(
      sendTelegramReply(
        config,
        { chatId: -1001, messageThreadId: 7, statusMessageId: 77 },
        "Approve?",
        { buttons: [{ text: "Approve", callbackData: "approve" }] },
      ),
    ).rejects.toBeInstanceOf(TelegramReplyKeyboardRejectedError);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([408, 503, 403] as const)(
    "does not prove keyboard rejection from untrusted status %s",
    async (status) => {
      vi.mocked(fetch).mockResolvedValueOnce(
        Response.json({ ok: status === 403, result: {} }, { status }),
      );
      const error: unknown = await sendTelegramReply(
        config,
        { chatId: -1001, messageThreadId: 7 },
        "Approve?",
        { lifecycle: true, buttons: [{ text: "Approve", callbackData: "approve" }] },
      ).catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(TelegramReplyKeyboardRejectedError);
      expect(error).not.toBeInstanceOf(TelegramReplyRateLimitError);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it.each(["photo", "album", "chunks", "placeholder"] as const)(
    "preserves %s progress while proving only the keyboard was rejected",
    async (kind) => {
      vi.useFakeTimers();
      const accepted: number[] = [];
      let id = 10;
      vi.mocked(fetch).mockImplementation(async (input, init) => {
        if (typeof init?.body === "string" && init.body.includes('"reply_markup"'))
          return Response.json({ ok: false, parameters: { retry_after: 0 } }, { status: 429 });
        if (kind === "album" && init?.body instanceof FormData) {
          accepted.push(11, 12);
          return Response.json({ ok: true, result: [{ message_id: 11 }, { message_id: 12 }] });
        }
        const messageId = String(input).endsWith("/editMessageText") ? 77 : ++id;
        accepted.push(messageId);
        return Response.json({ ok: true, result: { message_id: messageId } });
      });
      const result = sendTelegramReply(
        config,
        {
          chatId: -1001,
          messageThreadId: 7,
          ...(kind === "placeholder" ? { statusMessageId: 77 } : {}),
        },
        kind === "chunks" || kind === "placeholder" ? "x".repeat(9000) : "Approve?",
        {
          lifecycle: true,
          buttons: [{ text: "Approve", callbackData: "approve" }],
          ...(kind === "photo" || kind === "album"
            ? { images: kind === "album" ? [photo, photo] : [photo] }
            : {}),
        },
      ).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(10);
      const error = await result;
      expect(error).toBeInstanceOf(TelegramReplyPartialError);
      expect(error).not.toBeInstanceOf(TelegramReplyRateLimitError);
      expect(accepted.length).toBeGreaterThan(0);
      expect(error).toMatchObject({
        messageIds: accepted,
        cause: expect.any(TelegramReplyKeyboardRejectedError),
      });
      if (!(error instanceof Error) || !(error.cause instanceof TelegramReplyKeyboardRejectedError))
        throw new Error("missing keyboard rejection proof");
      expect(error.cause.cause).toBeInstanceOf(Error);
      expect(error).not.toHaveProperty("retryAfterMs");
    },
  );

  it.each([429, 403] as const)(
    "proves keyboard rejection after a definite HTML parse fallback status %s",
    async (status) => {
      vi.useFakeTimers();
      vi.mocked(fetch)
        .mockImplementation(async () =>
          Response.json({ ok: false, parameters: { retry_after: 0 } }, { status }),
        )
        .mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 11 } }))
        .mockResolvedValueOnce(
          Response.json(
            { ok: false, description: "Bad Request: can't parse entities" },
            { status: 400 },
          ),
        );
      const result = sendTelegramReply(config, { chatId: -1001, messageThreadId: 7 }, "Approve?", {
        lifecycle: true,
        images: [photo],
        buttons: [{ text: "Approve", callbackData: "approve" }],
      }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(10);
      expect(await result).toBeInstanceOf(TelegramReplyPartialError);
      expect(await result).toMatchObject({
        messageIds: [11],
        cause: expect.any(TelegramReplyKeyboardRejectedError),
      });
      expect(fetch).toHaveBeenCalledTimes(status === 429 ? 5 : 3);
      expect(vi.mocked(fetch).mock.calls.at(-1)?.[1]?.body).not.toContain('"parse_mode"');
    },
  );

  it.each(["throw", "retire"] as const)(
    "retains keyboard-only rejection across a later pre-HTTP guard %s",
    async (kind) => {
      vi.useFakeTimers();
      vi.mocked(fetch)
        .mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 11 } }))
        .mockResolvedValueOnce(shortRateLimit());
      let guards = 0;
      const result = sendTelegramReply(config, { chatId: -1001, messageThreadId: 7 }, "Approve?", {
        lifecycle: true,
        images: [photo],
        buttons: [{ text: "Approve", callbackData: "approve" }],
        startRequest: async (start, _signal, keyboard) => {
          if (keyboard && ++guards > 1) {
            if (kind === "retire") return null;
            throw new Error("keyboard authority changed");
          }
          return { request: start() };
        },
      }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await result).toBeInstanceOf(TelegramReplyPartialError);
      expect(await result).toMatchObject({
        messageIds: [11],
        cause: expect.any(TelegramReplyKeyboardRejectedError),
      });
      expect(await result).not.toBeInstanceOf(TelegramReplyRateLimitError);
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["network", "body timeout", "5xx", "malformed"] as const)(
    "clears keyboard rejection certainty when new keyboard HTTP ends with %s",
    async (failure) => {
      vi.useFakeTimers();
      let release: (value: unknown) => void = () => {};
      const held = new Promise<unknown>((resolve) => {
        release = resolve;
      });
      const response = Response.json({ ok: true, result: { message_id: 12 } });
      if (failure === "body timeout") vi.spyOn(response, "json").mockReturnValue(held);
      vi.mocked(fetch)
        .mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 11 } }))
        .mockResolvedValueOnce(shortRateLimit())
        .mockImplementationOnce(async () => {
          if (failure === "network") throw new Error("response lost");
          if (failure === "5xx") return Response.json({ ok: false }, { status: 503 });
          if (failure === "malformed") return Response.json({ ok: true, result: {} });
          return response;
        });
      try {
        const result = sendTelegramReply(
          config,
          { chatId: -1001, messageThreadId: 7 },
          "Approve?",
          {
            lifecycle: true,
            images: [photo],
            buttons: [{ text: "Approve", callbackData: "approve" }],
          },
        ).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(11_000);
        const error = await result;
        expect(error).toBeInstanceOf(TelegramReplyPartialError);
        expect(error).toMatchObject({ messageIds: [11] });
        if (!(error instanceof Error)) throw new Error("missing partial failure");
        expect(error.cause).not.toBeInstanceOf(TelegramReplyKeyboardRejectedError);
        expect(error).not.toBeInstanceOf(TelegramReplyRateLimitError);
        expect(fetch).toHaveBeenCalledTimes(3);
      } finally {
        release({ ok: true, result: { message_id: 12 } });
        await vi.advanceTimersByTimeAsync(0);
      }
    },
  );

  it("does not treat an early non-keyboard 429 as keyboard rejection", async () => {
    vi.useFakeTimers();
    vi.mocked(fetch)
      .mockImplementation(async () =>
        Response.json({ ok: false, parameters: { retry_after: 0 } }, { status: 429 }),
      )
      .mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 11 } }));
    const result = sendTelegramReply(
      config,
      { chatId: -1001, messageThreadId: 7 },
      "x".repeat(9000),
      {
        lifecycle: true,
        buttons: [{ text: "Approve", callbackData: "approve" }],
      },
    ).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10);
    const error = await result;
    expect(error).toBeInstanceOf(TelegramReplyPartialError);
    expect(error).toMatchObject({ messageIds: [11] });
    if (!(error instanceof Error)) throw new Error("missing partial failure");
    expect(error.cause).not.toBeInstanceOf(TelegramReplyKeyboardRejectedError);
  });

  it("keeps accepted keyboard authority when later placeholder cleanup fails", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 11 } }))
      .mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 12 } }))
      .mockRejectedValueOnce(new Error("placeholder cleanup response lost"));
    const result = await sendTelegramReply(
      config,
      { chatId: -1001, messageThreadId: 7, statusMessageId: 77 },
      "Approve?",
      {
        images: [photo],
        buttons: [{ text: "Approve", callbackData: "approve" }],
      },
    );
    expect(result).toMatchObject({ messageIds: [11, 12], keyboardAccepted: true });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("proves only keyboard rejection without a finite retry permission deadline", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 11 } }))
      .mockResolvedValueOnce(Response.json({ ok: false }, { status: 429 }));
    const error: unknown = await sendTelegramReply(
      config,
      { chatId: -1001, messageThreadId: 7 },
      "Approve?",
      {
        images: [photo],
        buttons: [{ text: "Approve", callbackData: "approve" }],
      },
    ).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(TelegramReplyPartialError);
    expect(error).not.toBeInstanceOf(TelegramReplyRateLimitError);
    expect(error).toMatchObject({
      messageIds: [11],
      cause: expect.any(TelegramReplyKeyboardRejectedError),
    });
    expect(error).not.toHaveProperty("retryAfterMs");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each(["throw", "retire"] as const)(
    "retains a short definite rejection when the next guard chooses %s before HTTP",
    async (fence) => {
      vi.useFakeTimers();
      vi.mocked(fetch).mockResolvedValueOnce(shortRateLimit());
      let guards = 0;
      const startRequest = vi.fn(async (start: () => Promise<Response>) => {
        if (++guards === 1) return { request: start() };
        if (fence === "retire") return null;
        throw new Error("credential changed before retry");
      });
      const result = sendTelegramReply(
        config,
        { chatId: -1001, messageThreadId: 7, statusMessageId: 77 },
        "Approve?",
        { lifecycle: true, startRequest },
      ).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1000);
      const failure = await result;
      expect(failure).toBeInstanceOf(TelegramReplyRateLimitError);
      expect(failure).toMatchObject({ retryAfterMs: 0 });
      expect(fetch).toHaveBeenCalledOnce();
      expect(startRequest).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("bounds a waiting retry guard and observes its late aborted start", async () => {
    vi.useFakeTimers();
    vi.mocked(fetch).mockResolvedValueOnce(shortRateLimit());
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let guards = 0;
    const admissions = vi.fn();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const startRequest = vi.fn(async (start: () => Promise<Response>, signal?: AbortSignal) => {
      if (++guards > 1) await held;
      expect(signal).toBeInstanceOf(AbortSignal);
      signal?.throwIfAborted();
      admissions();
      const request = start();
      expect(vi.mocked(fetch).mock.calls[0]?.[1]?.signal).toBe(signal);
      return { request };
    });
    try {
      const result = sendTelegramReply(config, { chatId: -1001, messageThreadId: 7 }, "Approve?", {
        lifecycle: true,
        startRequest,
      }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1000);
      const later = startRequest.mock.results[1];
      if (later?.type !== "return") throw new Error("missing held guard");
      const lateResult = later.value.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await result).toBeInstanceOf(TelegramReplyRateLimitError);
      expect(await result).toMatchObject({ retryAfterMs: 0 });
      expect(startRequest.mock.calls[1]?.[1]?.aborted).toBe(true);
      release();
      expect(await lateResult).toBeInstanceOf(Error);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetch).toHaveBeenCalledOnce();
      expect(admissions).toHaveBeenCalledOnce();
      expect(unhandled).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      release();
      process.off("unhandledRejection", unhandled);
    }
  });

  it.each([false, true])(
    "observes an aborted guard rejection after actual retry HTTP started=%s",
    async (started) => {
      vi.useFakeTimers();
      vi.mocked(fetch)
        .mockResolvedValueOnce(shortRateLimit())
        .mockRejectedValueOnce(new Error("new request response lost"));
      const unhandled = vi.fn();
      process.on("unhandledRejection", unhandled);
      let guards = 0;
      const startRequest = vi.fn((start: () => Promise<Response>) => {
        if (++guards === 1) return Promise.resolve({ request: start() });
        if (started) void start();
        vi.advanceTimersByTime(10_000);
        return Promise.reject(new Error("guard rejected after abort"));
      });
      try {
        const result = sendTelegramReply(
          config,
          { chatId: -1001, messageThreadId: 7 },
          "Approve?",
          { lifecycle: true, startRequest },
        ).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(1000);
        const failure = await result;
        expect(failure).toBeInstanceOf(Error);
        if (started) expect(failure).not.toBeInstanceOf(TelegramReplyRateLimitError);
        else {
          expect(failure).toBeInstanceOf(TelegramReplyRateLimitError);
          expect(failure).toMatchObject({ retryAfterMs: 0 });
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(fetch).toHaveBeenCalledTimes(started ? 2 : 1);
        expect(unhandled).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        process.off("unhandledRejection", unhandled);
      }
    },
  );

  it.each(["network", "deadline", "5xx", "malformed"] as const)(
    "discards prior rejection once retry HTTP starts and ends with %s",
    async (outcome) => {
      vi.useFakeTimers();
      let release: (response: Response) => void = () => {};
      const held = new Promise<Response>((resolve) => {
        release = resolve;
      });
      const fetchMock = vi.mocked(fetch).mockResolvedValueOnce(shortRateLimit());
      if (outcome === "network")
        fetchMock.mockRejectedValueOnce(new Error("new request accepted; response lost"));
      if (outcome === "deadline") fetchMock.mockImplementationOnce(() => held);
      if (outcome === "5xx")
        fetchMock.mockResolvedValueOnce(Response.json({ ok: false }, { status: 500 }));
      if (outcome === "malformed")
        fetchMock.mockResolvedValueOnce(Response.json({ ok: true, result: {} }));
      try {
        const result = sendTelegramReply(
          config,
          { chatId: -1001, messageThreadId: 7 },
          "Approve?",
          { lifecycle: true },
        ).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(1000);
        if (outcome === "deadline") await vi.advanceTimersByTimeAsync(10_000);
        const failure = await result;
        expect(failure).toBeInstanceOf(Error);
        expect(failure).not.toBeInstanceOf(TelegramReplyRateLimitError);
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        release(Response.json({ ok: true, result: { message_id: 55 } }));
      }
    },
  );

  it.each(["photo", "album", "chunks", "placeholder"] as const)(
    "keeps accepted %s progress partial when a short-rejection retry is fenced",
    async (kind) => {
      vi.useFakeTimers();
      const id = kind === "placeholder" ? 77 : 10;
      vi.mocked(fetch)
        .mockResolvedValueOnce(
          Response.json({
            ok: true,
            result:
              kind === "album" ? [{ message_id: 10 }, { message_id: 11 }] : { message_id: id },
          }),
        )
        .mockResolvedValueOnce(shortRateLimit());
      let guards = 0;
      const startRequest = vi.fn(async (start: () => Promise<Response>) => {
        if (++guards === 3) throw new Error("credential changed before retry");
        return { request: start() };
      });
      const result = sendTelegramReply(
        config,
        {
          chatId: -1001,
          messageThreadId: 7,
          ...(kind === "placeholder" ? { statusMessageId: 77 } : {}),
        },
        kind === "chunks" || kind === "placeholder" ? "x".repeat(5000) : "Approve?",
        {
          lifecycle: true,
          startRequest,
          images: kind === "album" ? [photo, photo] : kind === "photo" ? [photo] : [],
        },
      ).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1000);
      const failure = await result;
      expect(failure).toBeInstanceOf(TelegramReplyPartialError);
      expect(failure).not.toBeInstanceOf(TelegramReplyRateLimitError);
      expect(failure).toMatchObject({ messageIds: kind === "album" ? [10, 11] : [id] });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(startRequest).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["photo", "album", "chunks", "placeholder"] as const)(
    "never claims keyboard acceptance when the guard retires after accepted %s",
    async (kind) => {
      const id = kind === "placeholder" ? 77 : 10;
      vi.mocked(fetch).mockResolvedValue(
        Response.json({
          ok: true,
          result: kind === "album" ? [{ message_id: 10 }, { message_id: 11 }] : { message_id: id },
        }),
      );
      let admitted = false;
      const startRequest = vi.fn(async (start: () => Promise<Response>) => {
        if (admitted) return null;
        admitted = true;
        return { request: start() };
      });
      const result = await sendTelegramReply(
        config,
        {
          chatId: -1001,
          messageThreadId: 7,
          ...(kind === "placeholder" ? { statusMessageId: 77 } : {}),
        },
        kind === "chunks" || kind === "placeholder" ? "x".repeat(5000) : "Approve?",
        {
          images: kind === "album" ? [photo, photo] : kind === "photo" ? [photo] : [],
          buttons: [{ text: "Approve", callbackData: "approve" }],
          startRequest,
        },
      );
      expect(result.messageIds).toEqual(kind === "album" ? [10, 11] : [id]);
      expect(result).not.toHaveProperty("keyboardAccepted");
      expect(fetch).toHaveBeenCalledOnce();
      expect(startRequest).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["send", "edit", "not modified", "fallback", "parse fallback"] as const)(
    "records keyboard acceptance only after the %s mutation is acknowledged",
    async (kind) => {
      const fetchMock = vi.mocked(fetch);
      if (kind === "not modified")
        fetchMock.mockResolvedValueOnce(
          Response.json(
            { ok: false, description: "Bad Request: message is not modified" },
            { status: 400 },
          ),
        );
      else {
        if (kind === "fallback" || kind === "parse fallback")
          fetchMock.mockResolvedValueOnce(
            Response.json(
              {
                ok: false,
                description:
                  kind === "fallback"
                    ? "Bad Request: message unavailable"
                    : "Bad Request: can't parse entities",
              },
              { status: 400 },
            ),
          );
        fetchMock.mockResolvedValueOnce(
          Response.json({
            ok: true,
            result: { message_id: kind === "send" || kind === "fallback" ? 55 : 77 },
          }),
        );
      }
      const result = await sendTelegramReply(
        config,
        { chatId: -1001, messageThreadId: 7, ...(kind === "send" ? {} : { statusMessageId: 77 }) },
        "Approve?",
        { buttons: [{ text: "Approve", callbackData: "approve" }] },
      );
      expect(result.keyboardAccepted).toBe(true);
      expect(result.messageIds).toEqual([kind === "send" || kind === "fallback" ? 55 : 77]);
      expect(fetchMock).toHaveBeenCalledTimes(
        kind === "fallback" || kind === "parse fallback" ? 2 : 1,
      );
    },
  );

  it.each([
    { method: "sendMessage", images: [], lifecycle: false },
    { method: "sendMessage", images: [], lifecycle: true },
    { method: "sendPhoto", images: [photo], lifecycle: false },
    { method: "sendPhoto", images: [photo], lifecycle: true },
    { method: "sendMediaGroup", images: [photo, photo], lifecycle: false },
    { method: "sendMediaGroup", images: [photo, photo], lifecycle: true },
  ])(
    "does not resend accepted messages after response loss: $method lifecycle=$lifecycle",
    async ({ method, images, lifecycle }) => {
      const accepted: string[] = [];
      vi.mocked(fetch).mockImplementation(async (url) => {
        accepted.push(String(url).split("/").at(-1) as string);
        throw new Error("synthetic accepted send; response lost");
      });
      await expect(
        sendTelegramReply(config, { chatId: -1001, messageThreadId: 7 }, "x".repeat(5000), {
          images,
          lifecycle,
        }),
      ).rejects.toThrow("response lost");
      expect(accepted).toEqual([method]);
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["server error", "malformed success", "missing message id"])(
    "does not resend an uncertain message after %s",
    async (outcome) => {
      vi.mocked(fetch).mockResolvedValue(
        new Response(
          JSON.stringify(
            outcome === "server error"
              ? { ok: false }
              : outcome === "missing message id"
                ? { ok: true, result: {} }
                : { ok: true },
          ),
          { status: outcome === "server error" ? 500 : 200 },
        ),
      );
      await expect(sendTelegramReply(config, { chatId: 123 }, "done")).rejects.toThrow();
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it("does not replace an uncertain placeholder edit with a fresh message", async () => {
    vi.mocked(fetch).mockRejectedValue(new Error("accepted edit; response lost"));
    await expect(
      sendTelegramReply(config, { chatId: 123, statusMessageId: 77 }, "x".repeat(5000)),
    ).rejects.toThrow("response lost");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetch).mock.calls[0]?.[0]).toContain("/editMessageText");
  });

  it.each([400, 500])(
    "accepts only definite not-modified edit evidence: status=%s",
    async (status) => {
      vi.mocked(fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            ok: false,
            description: "Bad Request: message is not modified",
          }),
          { status },
        ),
      );
      const result = sendTelegramReply(config, { chatId: 123, statusMessageId: 77 }, "done");
      if (status === 400) await expect(result).resolves.toMatchObject({ messageIds: [77] });
      else await expect(result).rejects.toThrow();
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it("retains known album evidence when accepted text loses its response", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ok: true, result: [{ message_id: 10 }, { message_id: 11 }] }),
        ),
      )
      .mockRejectedValue(new Error("accepted text; response lost"));
    await expect(
      sendTelegramReply(config, { chatId: -1001, messageThreadId: 7 }, "x".repeat(5000), {
        images: [photo, photo],
      }),
    ).rejects.toThrow("message ids: 10, 11");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url).split("/").at(-1))).toEqual([
      "sendMediaGroup",
      "sendMessage",
    ]);
  });

  it.each([
    { outcome: "incomplete", result: [{ message_id: 10 }] },
    { outcome: "mixed validity", result: [{ message_id: 10 }, { message_id: "invalid" }] },
  ])("retains known IDs from $outcome album without later text or replay", async ({ result }) => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result })));
    const sent = sendTelegramReply(config, { chatId: -1001, messageThreadId: 7 }, "later text", {
      images: [photo, photo],
    });
    await expect(sent).rejects.toThrow("known message ids: 10");
    await expect(sent).rejects.toMatchObject({ messageIds: [10] });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url).split("/").at(-1))).toEqual([
      "sendMediaGroup",
    ]);
  });

  it.each([false, true])(
    "retains known chunk evidence before uncertain later text: placeholder=%s",
    async (placeholder) => {
      vi.mocked(fetch)
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ok: true, result: { message_id: 77 } })),
        )
        .mockRejectedValue(new Error("accepted later chunk; response lost"));
      const sent = sendTelegramReply(
        config,
        { chatId: 123, ...(placeholder ? { statusMessageId: 77 } : {}) },
        "x".repeat(9000),
      );
      await expect(sent).rejects.toThrow("message ids: 77");
      await expect(sent).rejects.toMatchObject({ messageIds: [77] });
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["text", "photo", "album", "placeholder", "rejected edit"] as const)(
    "reports zero-progress lifecycle rate limiting after %s",
    async (kind) => {
      vi.mocked(fetch).mockImplementation(async () =>
        Response.json({ ok: false, parameters: { retry_after: 60 } }, { status: 429 }),
      );
      if (kind === "rejected edit")
        vi.mocked(fetch).mockResolvedValueOnce(
          Response.json({ ok: false, description: "message unavailable" }, { status: 400 }),
        );
      const failure: unknown = await sendTelegramReply(
        config,
        {
          chatId: -1001,
          messageThreadId: 7,
          ...(kind === "placeholder" || kind === "rejected edit" ? { statusMessageId: 77 } : {}),
        },
        "Approve?",
        {
          lifecycle: true,
          images: kind === "album" ? [photo, photo] : kind === "photo" ? [photo] : [],
        },
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(TelegramReplyRateLimitError);
      expect(failure).toMatchObject({ retryAfterMs: 60_000 });
      expect(fetch).toHaveBeenCalledTimes(kind === "rejected edit" ? 2 : 1);
    },
  );

  it.each([
    "unknown edit",
    "accepted edit",
    "accepted chunk",
    "accepted photo",
    "accepted album",
    "network before 429",
    "server before 429",
    "malformed before 429",
    "rate limit then unknown",
  ] as const)("never reopens a whole notice after %s", async (kind) => {
    vi.useFakeTimers();
    const later429 = () =>
      Response.json({ ok: false, parameters: { retry_after: 60 } }, { status: 429 });
    vi.mocked(fetch).mockImplementation(async () => later429());
    if (kind === "unknown edit" || kind === "network before 429")
      vi.mocked(fetch).mockRejectedValueOnce(new Error("accepted request; response lost"));
    else if (kind === "server before 429")
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ok: false }, { status: 500 }));
    else if (kind === "malformed before 429")
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ok: true }));
    else if (kind === "rate limit then unknown") {
      vi.mocked(fetch)
        .mockResolvedValueOnce(
          Response.json({ ok: false, parameters: { retry_after: 0 } }, { status: 429 }),
        )
        .mockRejectedValueOnce(new Error("accepted retry; response lost"));
    } else
      vi.mocked(fetch).mockResolvedValueOnce(
        Response.json({
          ok: true,
          result:
            kind === "accepted album"
              ? [{ message_id: 10 }, { message_id: 11 }]
              : { message_id: 77 },
        }),
      );
    const posting = sendTelegramReply(
      config,
      {
        chatId: -1001,
        messageThreadId: 7,
        ...(kind.endsWith("edit") ? { statusMessageId: 77 } : {}),
      },
      "x".repeat(6000),
      {
        lifecycle: true,
        images:
          kind === "accepted album" ? [photo, photo] : kind === "accepted photo" ? [photo] : [],
      },
    ).catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    const failure = await posting;
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(TelegramReplyRateLimitError);
    expect(fetch).toHaveBeenCalledTimes(
      kind.startsWith("accepted") || kind === "rate limit then unknown" ? 2 : 1,
    );
    if (kind.startsWith("accepted")) expect(failure).toBeInstanceOf(TelegramReplyPartialError);
  });

  it.each(["photo fetch", "photo body", "album fetch", "album body"] as const)(
    "bounds lifecycle %s and preserves the request-start guard",
    async (kind) => {
      vi.useFakeTimers();
      const signals: AbortSignal[] = [];
      vi.mocked(fetch).mockImplementation((_url, init) => {
        signals.push(init?.signal as AbortSignal);
        if (kind.endsWith("fetch")) return new Promise(() => {});
        const response = new Response("{}");
        vi.spyOn(response, "json").mockImplementation(() => new Promise(() => {}));
        return Promise.resolve(response);
      });
      const startRequest = vi.fn(async (start: () => Promise<Response>) => ({ request: start() }));
      const posting = sendTelegramReply(config, { chatId: -1001, messageThreadId: 7 }, "Approve?", {
        lifecycle: true,
        images: kind.startsWith("album") ? [photo, photo] : [photo],
        startRequest,
      }).catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      const failure = await posting;
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(TelegramReplyRateLimitError);
      expect(startRequest).toHaveBeenCalledOnce();
      expect(fetch).toHaveBeenCalledOnce();
      expect(signals.every((signal) => signal.aborted)).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("bounds repeated definite rate-limit rejections without another mutation", async () => {
    vi.mocked(fetch).mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            ok: false,
            parameters: { retry_after: 0 },
            description: "Too Many Requests",
          }),
          { status: 429 },
        ),
    );
    await expect(sendTelegramReply(config, { chatId: 123 }, "done")).rejects.toThrow(
      "Too Many Requests",
    );
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("keeps a delivered placeholder edit when the continuation retires", async () => {
    vi.mocked(fetch).mockResolvedValue(Response.json({ ok: true, result: { message_id: 77 } }));
    let allowed = true;
    const startRequest = vi.fn(async (start: () => Promise<Response>) => {
      if (!allowed) return null;
      allowed = false;
      return { request: start() };
    });
    await expect(
      sendTelegramReply(
        config,
        { chatId: -1001, messageThreadId: 7, statusMessageId: 77 },
        "x".repeat(6000),
        {
          startRequest,
        },
      ),
    ).resolves.toEqual({ statusMessageIdConsumed: true, messageIds: [77] });
    expect(startRequest).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/\/editMessageText$/),
      expect.anything(),
    );
  });
});

describe("sendTelegramReply formatting", () => {
  const config = { token: "token-123" };
  const okId = (id: number): Response =>
    new Response(JSON.stringify({ ok: true, result: { message_id: id } }));
  const parseError = (): Response =>
    new Response(
      JSON.stringify({
        ok: false,
        description: "Bad Request: can't parse entities: Unsupported start tag",
      }),
      { status: 400 },
    );
  const bodyOf = (fetchMock: ReturnType<typeof vi.mocked<typeof fetch>>, call: number) =>
    JSON.parse(String((fetchMock.mock.calls[call]?.[1] as RequestInit).body)) as Record<
      string,
      unknown
    >;

  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends rendered HTML with parse_mode", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(okId(55));

    await sendTelegramReply(config, { chatId: 123 }, "a **b** <c> & `d`");

    expect(bodyOf(fetchMock, 0)).toEqual({
      chat_id: 123,
      text: "a <b>b</b> &lt;c&gt; &amp; <code>d</code>",
      parse_mode: "HTML",
    });
  });

  it("bolds the escaped session signature without parsing title markdown", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(okId(55));
    await sendTelegramReply(config, { chatId: 123, messageThreadId: 22 }, "\n\nDone **today**", {
      sessionLabel: "api-1 — <checkout> & **literal** `title`",
    });
    expect(bodyOf(fetchMock, 0)).toEqual({
      chat_id: 123,
      text: "<b>api-1 — &lt;checkout&gt; &amp; **literal** `title`</b>\n\nDone <b>today</b>",
      parse_mode: "HTML",
      message_thread_id: 22,
    });
  });

  it.each([undefined, 77])(
    "omits forum signatures for send/edit %s with buttons",
    async (statusMessageId) => {
      const fetchMock = vi.mocked(fetch);
      fetchMock.mockResolvedValueOnce(okId(statusMessageId ?? 55));
      await sendTelegramReply(
        config,
        {
          chatId: -1001,
          messageThreadId: 22,
          ...(statusMessageId !== undefined ? { statusMessageId } : {}),
        },
        "Done **today**",
        {
          sessionLabel: "api-1 — Task title",
          buttons: [{ text: "Yes", callbackData: "spur_choice:t0" }],
        },
      );
      expect(bodyOf(fetchMock, 0)).toMatchObject({
        text: "Done <b>today</b>",
        reply_markup: { inline_keyboard: [[{ text: "Yes", callback_data: "spur_choice:t0" }]] },
      });
    },
  );

  it("keeps explicit administrative group-main sends free of topic creation", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(okId(55));
    await sendTelegramReply(config, { chatId: -1001 }, "Done", {
      sessionLabel: "api-1 — Task title",
    });
    expect(bodyOf(fetchMock, 0)).toMatchObject({ text: "<b>api-1 — Task title</b>\n\nDone" });
    expect(bodyOf(fetchMock, 0)).not.toHaveProperty("message_thread_id");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("omits forum signatures on chunking and plain parse-error fallback", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(parseError())
      .mockResolvedValueOnce(okId(55))
      .mockResolvedValueOnce(okId(56));
    await sendTelegramReply(config, { chatId: -1001, messageThreadId: 22 }, "x".repeat(4097), {
      sessionLabel: "api-1",
    });
    expect(bodyOf(fetchMock, 1)).toMatchObject({ text: "x".repeat(4096), message_thread_id: 22 });
    expect(bodyOf(fetchMock, 1)).not.toHaveProperty("parse_mode");
    expect(bodyOf(fetchMock, 2)).toMatchObject({ text: "x", message_thread_id: 22 });
  });

  it("keeps one empty line after an id-only signature when editing a placeholder with buttons", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(okId(77));
    const result = await sendTelegramReply(config, { chatId: 123, statusMessageId: 77 }, "Pick", {
      sessionLabel: "api-1",
      buttons: [{ text: "Yes", callbackData: "spur_choice:t0" }],
    });
    expect(bodyOf(fetchMock, 0)).toMatchObject({
      message_id: 77,
      text: "<b>api-1</b>\n\nPick",
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: [[{ text: "Yes", callback_data: "spur_choice:t0" }]] },
    });
    expect(result).toEqual({
      statusMessageIdConsumed: true,
      messageIds: [77],
      keyboardAccepted: true,
    });
  });
  it.each([
    { mode: "outside forum", chatId: 123, statusMessageId: undefined },
    { mode: "forum send", chatId: -1001, statusMessageId: undefined },
    { mode: "forum placeholder edit", chatId: -1001, statusMessageId: 55 },
  ])(
    "renders consent once with purpose keyboard/thread in $mode",
    async ({ chatId, statusMessageId }) => {
      const record = proposeConsent(
        {
          session: "api-1",
          repository: "owner/repo",
          branch: "feature/change",
          baseBranch: "main",
          projectId: "api",
          manifest: {
            version: 1,
            repository: "owner/repo",
            baseBranch: "main",
            surfaces: [
              {
                kind: "CLI",
                id: "run",
                before: ["no flag"],
                after: ["--dry-run"],
                constraints: ["no process created"],
              },
            ],
          },
        },
        null,
      );
      const fetchMock = vi.mocked(fetch);
      fetchMock.mockResolvedValueOnce(okId(55));
      await sendTelegramReply(
        config,
        { chatId, messageThreadId: 22, ...(statusMessageId ? { statusMessageId } : {}) },
        `Approve scope\n\n${presentConsent(record)}`,
        {
          sessionLabel: "api-1 — Scope <review>",
          buttons: [
            { text: "Approve interface", callbackData: "spur_choice:approve" },
            { text: "Reject", callbackData: "spur_choice:reject" },
            { text: "Revoke", callbackData: "spur_choice:revoke" },
          ],
        },
      );
      const payload = bodyOf(fetchMock, 0);
      expect(payload).toMatchObject({
        chat_id: chatId,
        ...(statusMessageId ? { message_id: statusMessageId } : { message_thread_id: 22 }),
        reply_markup: {
          inline_keyboard: [
            [{ text: "Approve interface", callback_data: "spur_choice:approve" }],
            [{ text: "Reject", callback_data: "spur_choice:reject" }],
            [{ text: "Revoke", callback_data: "spur_choice:revoke" }],
          ],
        },
      });
      if (typeof payload.text !== "string") throw new Error("missing Telegram text");
      if (chatId > 0) {
        expect(payload.text).toContain("<b>api-1 — Scope &lt;review&gt;</b>\n\nApprove scope");
        expect(payload.text.match(/api-1/g)).toHaveLength(1);
      } else {
        expect(payload.text).toMatch(/^Approve scope/);
        expect(payload.text).not.toContain("api-1");
        expect(payload.text).not.toContain("Scope &lt;review&gt;");
      }
      for (const clause of ["Approve scope", "no flag", "--dry-run", "no process created"]) {
        expect(payload.text.split(clause)).toHaveLength(2);
      }
      expect(payload.text).toContain("<b>Interface approval</b>");
      expect(payload.text).toContain(
        "\n\n<b>CLI: run</b>\nBefore: no flag\nAfter: --dry-run\nConstraints: no process created",
      );
      expect(payload.text).not.toContain("none");
      expect(fetchMock.mock.calls[0]?.[0]).toMatch(
        statusMessageId ? /\/editMessageText$/ : /\/sendMessage$/,
      );
      expect(record.decision).toBe("pending");
    },
  );

  it("includes the signature in the first chunk limit without repeating it on continuation", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(okId(55)).mockResolvedValueOnce(okId(56));
    await sendTelegramReply(config, { chatId: 123 }, "x".repeat(4096), { sessionLabel: "api-1" });
    expect(bodyOf(fetchMock, 0)["text"]).toBe(`<b>api-1</b>\n\n${"x".repeat(4089)}`);
    expect(bodyOf(fetchMock, 1)["text"]).toBe("x".repeat(7));
  });

  it("keeps the literal signature and separator on plain parse-error fallback", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(parseError()).mockResolvedValueOnce(okId(56));
    await sendTelegramReply(config, { chatId: 123 }, "Done **today**", {
      sessionLabel: "api-1 — <checkout>",
    });
    expect(bodyOf(fetchMock, 1)["text"]).toBe("api-1 — <checkout>\n\nDone **today**");
    expect(bodyOf(fetchMock, 1)).not.toHaveProperty("parse_mode");
  });

  it("resends one chunk as plain text when Telegram cannot parse entities", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(parseError()).mockResolvedValueOnce(okId(56));

    const result = await sendTelegramReply(config, { chatId: 123 }, "a **b**", {
      buttons: [{ text: "Yes", callbackData: "spur_choice:t0" }],
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const retry = bodyOf(fetchMock, 1);
    expect(retry["text"]).toBe("a **b**");
    expect(retry).not.toHaveProperty("parse_mode");
    expect(retry["reply_markup"]).toEqual(bodyOf(fetchMock, 0)["reply_markup"]);
    expect(result.messageIds).toEqual([56]);
  });

  it("does not treat a non-400 rejection as a parse error", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, description: "Forbidden: can't parse entities" }), {
        status: 403,
      }),
    );

    await expect(sendTelegramReply(config, { chatId: 123 }, "a **b**")).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not loop when the plain resend is rejected too", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(parseError()).mockResolvedValueOnce(parseError());

    await expect(sendTelegramReply(config, { chatId: 123 }, "a **b**")).rejects.toThrow(
      "can't parse entities",
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries a placeholder edit as plain text before sending new", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(parseError())
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: true })));

    const result = await sendTelegramReply(config, { chatId: 123, statusMessageId: 77 }, "a **b**");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(bodyOf(fetchMock, 0)["parse_mode"]).toBe("HTML");
    expect(bodyOf(fetchMock, 1)).toEqual({ chat_id: 123, message_id: 77, text: "a **b**" });
    expect(result.messageIds).toEqual([77]);
  });

  it("falls to a plain new message when the plain edit retry fails too", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(parseError())
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: false, description: "message to edit not found" }), {
          status: 400,
        }),
      )
      .mockResolvedValueOnce(okId(90));

    const result = await sendTelegramReply(config, { chatId: 123, statusMessageId: 77 }, "a **b**");

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const created = bodyOf(fetchMock, 2);
    expect(created["text"]).toBe("a **b**");
    expect(created).not.toHaveProperty("parse_mode");
    expect(result.messageIds).toEqual([90]);
  });

  it("splits on the last newline and never inside a surrogate pair", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async () => okId(55));
    const lines = `${"a".repeat(3000)}\n${"b".repeat(3000)}`;
    await sendTelegramReply(config, { chatId: 123 }, lines);
    expect(bodyOf(fetchMock, 0)["text"]).toBe("a".repeat(3000));
    expect(bodyOf(fetchMock, 1)["text"]).toBe("b".repeat(3000));

    fetchMock.mockClear();
    const emoji = "\u{1F600}";
    await sendTelegramReply(config, { chatId: 123 }, `${"x".repeat(4095)}${emoji}tail`);
    expect(bodyOf(fetchMock, 0)["text"]).toBe("x".repeat(4095));
    expect(bodyOf(fetchMock, 1)["text"]).toBe(`${emoji}tail`);
  });

  it("closes and reopens a fence across chunks", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async () => okId(55));
    const code = Array.from({ length: 700 }, (_, index) => `line ${index}`).join("\n");

    await sendTelegramReply(config, { chatId: 123 }, `\`\`\`ts\n${code}\n\`\`\`\ndone`);

    const first = String(bodyOf(fetchMock, 0)["text"]);
    const second = String(bodyOf(fetchMock, 1)["text"]);
    expect(first.startsWith('<pre><code class="language-ts">')).toBe(true);
    expect(first.endsWith("</code></pre>")).toBe(true);
    expect(second.startsWith('<pre><code class="language-ts">')).toBe(true);
    expect(second.endsWith("done")).toBe(true);
  });
});

describe("editTelegramTopic", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts editForumTopic with name and reports success", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: true })));

    await expect(
      editTelegramTopic({ token: "token-123" }, -1001, 22, "🟡 api-1 codex"),
    ).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.telegram.org/bottoken-123/editForumTopic",
      expect.objectContaining({
        body: JSON.stringify({
          chat_id: -1001,
          message_thread_id: 22,
          name: "🟡 api-1 codex",
        }),
      }),
    );
  });

  it("reports false for a non-ok editForumTopic response without throwing", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, description: "topic not found" }), {
        status: 400,
      }),
    );

    await expect(
      editTelegramTopic({ token: "token-123" }, -1001, 22, "🟡 api-1 codex"),
    ).resolves.toBe(false);
  });

  it("does not hold a lifecycle operation for a long edit rate-limit window", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify({ ok: false, parameters: { retry_after: 60 } }), {
          status: 429,
        }),
    );
    vi.useFakeTimers();
    try {
      const edit = editTelegramTopic({ token: "token-123" }, -1001, 22, "New title");
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
      await expect(edit).resolves.toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts an already-applied name as success", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, description: "Bad Request: TOPIC_NOT_MODIFIED" }), {
        status: 400,
      }),
    );

    await expect(
      editTelegramTopic({ token: "token-123" }, -1001, 22, "🟡 api-1 codex"),
    ).resolves.toBe(true);
  });
});

describe("sendTelegramChatAction", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends one typing action without retry", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: true })));

    await expect(sendTelegramChatAction({ token: "token-123" }, -1001, 22)).resolves.toEqual({});

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.telegram.org/bottoken-123/sendChatAction",
      expect.objectContaining({
        body: JSON.stringify({ chat_id: -1001, action: "typing", message_thread_id: 22 }),
      }),
    );
  });

  it("reports retry_after on 429 and never retries or throws", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: false,
          description: "Too Many Requests",
          parameters: { retry_after: 12 },
        }),
        { status: 429 },
      ),
    );

    await expect(sendTelegramChatAction({ token: "token-123" }, 123)).resolves.toEqual({
      retryAfterMs: 12_000,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("swallows a network error without retrying", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockRejectedValueOnce(new Error("network down"));

    await expect(sendTelegramChatAction({ token: "token-123" }, 123)).resolves.toEqual({});
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

function fetchFailure(cause: unknown): TypeError {
  return new TypeError("fetch failed", { cause });
}

function sysError(code: string, syscall?: string): Error {
  return Object.assign(new Error(code), { code, ...(syscall ? { syscall } : {}) });
}

describe("telegram create classification", () => {
  it.each([
    ["ECONNREFUSED", "connect"],
    ["EHOSTUNREACH", "connect"],
    ["ENETUNREACH", "connect"],
    ["ENOTFOUND", "getaddrinfo"],
    ["EAI_AGAIN", "getaddrinfo"],
    ["EAI_NONAME", "getaddrinfo"],
  ])("classifies only proven pre-send create failures as never sent: %s", (code, syscall) => {
    expect(telegramCreateNeverSent(fetchFailure(sysError(code, syscall)))).toBe(true);
    expect(
      telegramCreateNeverSent(
        fetchFailure(
          new AggregateError([sysError(code, syscall), sysError(code, syscall)], "all refused"),
        ),
      ),
    ).toBe(true);
  });

  it.each([
    ["ECONNRESET", fetchFailure(sysError("ECONNRESET", "read"))],
    ["UND_ERR_SOCKET", fetchFailure(sysError("UND_ERR_SOCKET"))],
    ["EHOSTUNREACH write", fetchFailure(sysError("EHOSTUNREACH", "write"))],
    ["EHOSTUNREACH read", fetchFailure(sysError("EHOSTUNREACH", "read"))],
    ["ECONNREFUSED no syscall", fetchFailure(sysError("ECONNREFUSED"))],
    ["ENOTFOUND connect", fetchFailure(sysError("ENOTFOUND", "connect"))],
    ["CERT_HAS_EXPIRED", fetchFailure(sysError("CERT_HAS_EXPIRED"))],
    ["UND_ERR_CONNECT_TIMEOUT", fetchFailure(sysError("UND_ERR_CONNECT_TIMEOUT"))],
    ["AbortError", new DOMException("aborted", "AbortError")],
    ["cause-less TypeError", new TypeError("fetch failed")],
    ["plain Error", Object.assign(new Error("x"), { cause: sysError("ECONNREFUSED", "connect") })],
    [
      "mixed AggregateError",
      fetchFailure(
        new AggregateError([sysError("ECONNREFUSED", "connect"), sysError("ECONNREFUSED")], "mix"),
      ),
    ],
    ["empty AggregateError", fetchFailure(new AggregateError([], "none"))],
  ])("keeps ambiguous create failure unknown: %s", (_name, error) => {
    expect(telegramCreateNeverSent(error)).toBe(false);
  });

  it("keeps a 5xx API response unknown", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ ok: false, description: "boom" }), { status: 500 }),
        ),
    );
    const failure: unknown = await createTelegramTopic({ token: "fixture" }, -1001, "x").catch(
      (error: unknown) => error,
    );
    expect(telegramCreateNeverSent(failure)).toBe(false);
    vi.unstubAllGlobals();
  });

  it("telegramErrorDetail names code and status and redacts token", async () => {
    expect(telegramErrorDetail(fetchFailure(sysError("ECONNREFUSED", "connect")), "tok-123")).toBe(
      "fetch failed (cause ECONNREFUSED)",
    );
    expect(telegramErrorDetail(new Error("bad tok-123 url"), "tok-123")).toBe(
      "bad <telegram-token> url",
    );
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ ok: false, description: "no tok-123" }), { status: 403 }),
        ),
    );
    const failure: unknown = await createTelegramTopic({ token: "tok-123" }, -1001, "x").catch(
      (error: unknown) => error,
    );
    vi.unstubAllGlobals();
    const detail = telegramErrorDetail(failure, "tok-123");
    expect(detail).toContain("status 403");
    expect(detail).not.toContain("tok-123");
  });
});
