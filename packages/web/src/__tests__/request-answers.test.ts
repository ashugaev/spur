import { describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { AnswerOutcomeUnknown, RequestAnswers } from "../lib/request-answers";
import type { RequestAnswerValue, SessionRequest } from "../lib/types";

function session(id = "request-a") {
  return {
    id: "session-a",
    request: {
      kind: "question",
      id,
      askedAt: "2026-12-13T00:00:00Z",
      questions: [{ question: "Continue?", options: [], images: [], imageBytes: [] }],
      answers: [],
      current: 0,
    } as SessionRequest,
  };
}
const answer = { requestId: "request-a", questionIndex: 0, text: "Yes" };
function delayed() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("request answer optimistic cache", () => {
  it("consumes the exact question immediately while network is delayed, without claiming acceptance", async () => {
    const store = new RequestAnswers();
    const row = session();
    const network = delayed();
    const notify = vi.fn();
    store.subscribe(notify);
    const send = store.submit(row, answer, () => network.promise);
    expect(store.consumed(row)).toBe(true);
    expect(store.project(row).request).toMatchObject({
      current: 1,
      answers: [{ kind: "text", text: "Yes" }],
    });
    expect(notify).toHaveBeenCalledTimes(1);
    network.resolve(new Response(null, { status: 200 }));
    await send;
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it("blocks repeated clicks and another mounted caller synchronously", async () => {
    const store = new RequestAnswers();
    const network = delayed();
    const transport = vi.fn(() => network.promise);
    const first = store.submit(session(), answer, transport);
    await expect(store.submit(session(), answer, transport)).rejects.toBeInstanceOf(
      AnswerOutcomeUnknown,
    );
    expect(transport).toHaveBeenCalledTimes(1);
    network.resolve(new Response());
    await first;
    await expect(store.submit(session(), answer, transport)).rejects.toBeInstanceOf(
      AnswerOutcomeUnknown,
    );
  });

  it("fences stale polls and events after success and after a confirming snapshot", async () => {
    const store = new RequestAnswers();
    const row = session();
    await store.submit(row, answer, async () => new Response());
    const projected = store.project(row);
    store.observe(projected);
    for (const stale of [row, { ...row }, structuredClone(row)])
      expect(store.consumed(stale)).toBe(true);
    expect(row.request).toMatchObject({ current: 0, answers: [] });
  });

  it("rolls back both raw and shared projected cache snapshots on definite refusal, then permits explicit retry", async () => {
    const store = new RequestAnswers();
    const row = session();
    const network = delayed();
    const send = store.submit(row, answer, () => network.promise);
    const cached = store.project(row);
    network.resolve(new Response(null, { status: 403 }));
    expect(await send).toMatchObject({ status: 403 });
    expect(store.consumed(row)).toBe(false);
    expect(store.project(cached).request).toEqual(row.request);
    await store.submit(row, answer, async () => new Response());
    expect(store.consumed(row)).toBe(true);
  });

  it("does not hide a new question arriving while the old answer settles", async () => {
    const store = new RequestAnswers();
    const old = session();
    const next = session("request-b");
    const network = delayed();
    const send = store.submit(old, answer, () => network.promise);
    expect(store.consumed(next)).toBe(false);
    expect(store.project(next)).toBe(next);
    network.resolve(new Response());
    await send;
    expect(store.consumed(next)).toBe(false);
    await store.submit(next, { ...answer, requestId: "request-b" }, async () => new Response());
    expect(store.consumed(next)).toBe(true);
  });

  it("does not roll back a new request when the old one fails", async () => {
    const store = new RequestAnswers();
    const network = delayed();
    const next = session("request-b");
    const send = store.submit(session(), answer, () => network.promise);
    await store.submit(next, { ...answer, requestId: "request-b" }, async () => new Response());
    network.resolve(new Response(null, { status: 400 }));
    await send;
    expect(store.consumed(next)).toBe(true);
    expect(store.consumed(session())).toBe(false);
  });

  it.each(["disconnect", "server-error"])(
    "retains UNKNOWN %s and never replays it",
    async (failure) => {
      const store = new RequestAnswers();
      const transport = vi.fn(async () => {
        if (failure === "disconnect") throw new Error("Connection reset after POST");
        return new Response(null, { status: 502 });
      });
      await expect(store.submit(session(), answer, transport)).rejects.toBeInstanceOf(
        AnswerOutcomeUnknown,
      );
      await expect(store.submit(session(), answer, transport)).rejects.toBeInstanceOf(
        AnswerOutcomeUnknown,
      );
      expect(transport).toHaveBeenCalledTimes(1);
      expect(store.consumed(session())).toBe(true);
    },
  );

  it("projects only the answered index and lets the next question surface", async () => {
    const store = new RequestAnswers();
    const row = session();
    if (row.request.kind !== "question") throw new Error("fixture");
    row.request.questions.push({
      question: "Which branch?",
      options: [],
      images: [],
      imageBytes: [],
    });
    await store.submit(row, answer, async () => new Response());
    expect(store.consumed(row)).toBe(false);
    expect(store.project(row).request).toMatchObject({ current: 1 });
    await store.submit(
      store.project(row),
      { ...answer, questionIndex: 1 },
      async () => new Response(),
    );
    expect(store.consumed(row)).toBe(true);
  });

  it("keeps menu and interface consent on the same guarded path", async () => {
    const store = new RequestAnswers();
    const row = {
      id: "session-a",
      request: { kind: "menu", id: "menu-a", question: "Pick", options: [] } as SessionRequest,
    };
    const network = delayed();
    const send = store.submit(row, { menuId: "menu-a", optionIndex: 1 }, () => network.promise);
    expect(store.consumed(row)).toBe(true);
    network.resolve(new Response(null, { status: 409 }));
    await send;
    const consent = {
      id: row.id,
      request: { kind: "consent", id: "challenge-a" } as SessionRequest,
    };
    await store.submit(
      consent,
      { challenge: "challenge-a", decision: "approved" },
      async () => new Response(JSON.stringify({ reason: "policy_changed" }), { status: 409 }),
    );
    expect(store.consumed(consent)).toBe(false);
    await store.submit(
      consent,
      { challenge: "challenge-a", decision: "rejected" },
      async () => new Response(),
    );
    expect(store.consumed(consent)).toBe(true);
  });

  it("isolates sessions and rejects mismatched ownership", async () => {
    const store = new RequestAnswers();
    await store.submit(session(), answer, async () => new Response());
    expect(store.consumed({ ...session(), id: "other-session" })).toBe(false);
    const transport = vi.fn(async () => new Response());
    await expect(store.submit(session("new-request"), answer, transport)).rejects.toThrow(
      "Question changed",
    );
    expect(transport).not.toHaveBeenCalled();
  });

  it("keeps the board shared query cache optimistic across stale reads and restores it on rejection", async () => {
    const store = new RequestAnswers();
    const client = new QueryClient({
      defaultOptions: { queries: { structuralSharing: false, gcTime: Infinity } },
    });
    const key = ["sessions"];
    const row = session();
    const network = delayed();
    client.setQueryData(key, { sessions: [row] });
    const unsubscribe = store.subscribe(() =>
      client.setQueryData<{ sessions: (typeof row)[] }>(
        key,
        (old) => old && { sessions: old.sessions.map((entry) => store.project(entry)) },
      ),
    );
    try {
      const send = store.submit(row, answer, () => network.promise);
      expect(client.getQueryData(key)).toMatchObject({ sessions: [{ request: { current: 1 } }] });
      client.setQueryData(key, { sessions: [store.project(structuredClone(row))] });
      expect(client.getQueryData(key)).toMatchObject({ sessions: [{ request: { current: 1 } }] });
      network.resolve(new Response(null, { status: 422 }));
      await send;
      expect(client.getQueryData(key)).toMatchObject({
        sessions: [{ request: { current: 0, answers: [] } }],
      });
    } finally {
      unsubscribe();
      client.clear();
    }
  });

  it("does not carry the fence to a new daemon generation", async () => {
    const store = new RequestAnswers();
    const old = {
      ...session(),
      lifecycle: { instanceId: "daemon-a", revision: 0, operation: null },
    };
    await store.submit(old, answer, async () => new Response());
    expect(
      store.consumed({ ...old, lifecycle: { ...old.lifecycle, instanceId: "daemon-b" } }),
    ).toBe(false);
  });

  it("reconciles an UNKNOWN answer from authoritative progress before permitting the next index", async () => {
    const store = new RequestAnswers();
    const row = session();
    if (row.request.kind !== "question") throw new Error("fixture");
    row.request.questions.push({ question: "Next?", options: [], images: [], imageBytes: [] });
    await expect(
      store.submit(row, answer, async () => {
        throw new Error("lost response");
      }),
    ).rejects.toBeInstanceOf(AnswerOutcomeUnknown);
    await expect(
      store.submit(store.project(row), { ...answer, questionIndex: 1 }, async () => new Response()),
    ).rejects.toBeInstanceOf(AnswerOutcomeUnknown);
    store.observe({
      ...row,
      request: { ...row.request, answers: [{ kind: "text", text: "Yes" }], current: 1 },
    });
    await store.submit(
      store.project(row),
      { ...answer, questionIndex: 1 },
      async () => new Response(),
    );
    expect(store.consumed(row)).toBe(true);
  });

  it("keeps optimistic dialog snapshots distinct from authoritative answers during UNKNOWN and reopen", async () => {
    const store = new RequestAnswers();
    const row = session();
    const network = delayed();
    const send = store.submit(row, answer, () => network.promise);
    const opened = store.project(row);
    expect(store.unsettled(opened)).toBe("pending");
    expect(store.authoritativeRequest(opened)).toMatchObject({ answers: [], current: 0 });
    network.resolve(new Response(null, { status: 502 }));
    await expect(send).rejects.toBeInstanceOf(AnswerOutcomeUnknown);
    const reopened = store.project(opened);
    expect(store.unsettled(reopened)).toBe("unknown");
    expect(store.authoritativeRequest(reopened)).toMatchObject({ answers: [], current: 0 });
    expect(store.project(reopened).request).toMatchObject({ current: 1 });
  });

  it("preserves another source's authoritative answer against later stale snapshots", async () => {
    const store = new RequestAnswers();
    const row = session();
    if (row.request.kind !== "question") throw new Error("fixture");
    await store.submit(row, answer, async () => new Response());
    store.observe({
      ...row,
      request: {
        ...row.request,
        answers: [{ kind: "text", text: "No, answered elsewhere" }],
        current: 1,
      },
    });
    expect(store.project(structuredClone(row)).request).toMatchObject({
      answers: [{ kind: "text", text: "No, answered elsewhere" }],
    });
  });

  it.each([false, true])(
    "retains both authoritative indices across stale reads (local submission: %s)",
    async (submitLocally) => {
      const store = new RequestAnswers();
      const row = {
        ...session(),
        lifecycle: { instanceId: "daemon-a", revision: 0, operation: null },
      };
      if (row.request.kind !== "question") throw new Error("fixture");
      row.request.questions.push({ question: "Next?", options: [], images: [], imageBytes: [] });
      const network = delayed();
      const original = submitLocally ? store.submit(row, answer, () => network.promise) : undefined;
      expect(store.unsettled(row)).toBe(submitLocally ? "pending" : undefined);
      const answers: RequestAnswerValue[] = [
        { kind: "text", text: "Confirmed elsewhere" },
        { kind: "options", values: ["Second", "First"] },
      ];
      const confirmed = { ...row.request, answers, current: 2 };
      store.observe({ ...row, request: confirmed });
      const stale = structuredClone(row);
      store.observe(stale);
      expect(store.authoritativeRequest(stale)).toEqual(confirmed);
      expect(store.project(stale).request).toEqual(confirmed);
      expect(store.consumed(stale)).toBe(true);
      expect(store.unsettled(stale)).toBeUndefined();

      const next = { ...row, request: { ...row.request, id: "request-b" } };
      const newGeneration = { ...row, lifecycle: { ...row.lifecycle, instanceId: "daemon-b" } };
      expect(store.consumed(next)).toBe(false);
      expect(store.project(newGeneration)).toBe(newGeneration);
      if (original) {
        network.resolve(new Response(null, { status: 409 }));
        expect(await original).toBeUndefined();
      }
      expect(store.project(next)).toBe(next);
      expect(store.consumed(next)).toBe(false);
      expect(store.authoritativeRequest(stale)).toEqual(confirmed);
    },
  );

  it.each(["disconnect", "server-error", "definite-refusal"])(
    "keeps authoritative confirmation when the older POST settles as %s",
    async (outcome) => {
      const store = new RequestAnswers();
      const row = session();
      if (row.request.kind !== "question") throw new Error("fixture");
      row.request.questions.push({ question: "Next?", options: [], images: [], imageBytes: [] });
      let resolve!: (response: Response) => void;
      let reject!: (error: Error) => void;
      const network = new Promise<Response>((done, fail) => {
        resolve = done;
        reject = fail;
      });
      const original = store.submit(row, answer, () => network);
      store.observe({
        ...row,
        request: {
          ...row.request,
          answers: [{ kind: "text", text: "Confirmed elsewhere" }],
          current: 1,
        },
      });
      if (outcome === "disconnect") reject(new Error("Late disconnect"));
      else resolve(new Response(null, { status: outcome === "server-error" ? 502 : 403 }));
      // The authoritative read, not an invented successful POST, confirms this index.
      expect(await original).toBeUndefined();
      expect(store.unsettled(row)).toBeUndefined();
      expect(store.authoritativeRequest(row)).toMatchObject({
        current: 1,
        answers: [{ kind: "text", text: "Confirmed elsewhere" }],
      });
      expect(store.project(structuredClone(row)).request).toMatchObject({
        current: 1,
        answers: [{ kind: "text", text: "Confirmed elsewhere" }],
      });
      await store.submit(
        store.project(row),
        { ...answer, questionIndex: 1 },
        async () => new Response(),
      );
      expect(store.consumed(row)).toBe(true);
    },
  );

  it("does not promote a rejected 409-index payload to an authoritative answer", async () => {
    const store = new RequestAnswers();
    const row = session();
    if (row.request.kind !== "question") throw new Error("fixture");
    await store.submit(
      row,
      answer,
      async () => new Response(JSON.stringify({ reason: "index" }), { status: 409 }),
    );
    expect(store.consumed(row)).toBe(true);
    expect(store.authoritativeRequest(row)).toMatchObject({ answers: [], current: 0 });
    store.observe({
      ...row,
      request: { ...row.request, answers: [{ kind: "text", text: "No" }], current: 1 },
    });
    expect(store.authoritativeRequest(row)).toMatchObject({
      answers: [{ kind: "text", text: "No" }],
      current: 1,
    });
  });

  it("retains raw provenance for confirmed cache projections before a newer canonical read", async () => {
    const store = new RequestAnswers();
    const row = session();
    if (row.request.kind !== "question") throw new Error("fixture");
    await store.submit(row, answer, async () => new Response());
    const cached = store.project(row);
    expect(cached.request).toMatchObject({ answers: [{ kind: "text", text: "Yes" }] });
    store.observe({
      ...row,
      request: { ...row.request, answers: [{ kind: "text", text: "No" }], current: 1 },
    });
    expect(store.project(cached).request).toMatchObject({
      answers: [{ kind: "text", text: "No" }],
    });
    expect(store.authoritativeRequest(cached)).toMatchObject({
      answers: [{ kind: "text", text: "No" }],
    });
  });
});
