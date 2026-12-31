import type {
  DashboardSession,
  RequestAnswerValue,
  SessionRequest,
  SessionRequestAnswer,
} from "./types";

type RequestSession = Pick<DashboardSession, "id" | "request" | "lifecycle">;
type AnswerIntent = {
  answer?: RequestAnswerValue;
  confirmed: boolean;
  state: "pending" | "accepted" | "unknown";
};

export class AnswerOutcomeUnknown extends Error {
  constructor() {
    super("Answer delivery is unconfirmed. Refresh to check its status before answering again.");
  }
}

/** Page-local delivery fences: stale polls/events cannot restore a consumed request index. */
export class RequestAnswers {
  private intents = new Map<string, Map<number, AnswerIntent>>();
  private originals = new WeakMap<SessionRequest, SessionRequest>();
  private listeners = new Set<() => void>();
  private revision = 0;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  snapshot = () => this.revision;

  private key(session: RequestSession, request: SessionRequest): string {
    return JSON.stringify([session.lifecycle?.instanceId, session.id, request.kind, request.id]);
  }

  private publish() {
    this.revision += 1;
    for (const listener of this.listeners) listener();
  }

  authoritativeRequest(session: RequestSession): SessionRequest | undefined {
    const request = session.request && (this.originals.get(session.request) ?? session.request);
    if (request?.kind !== "question") return request;
    const entries = this.intents.get(this.key(session, request));
    const answers = [...request.answers];
    while (answers.length < request.questions.length) {
      const intent = entries?.get(answers.length);
      if (!intent?.confirmed || !intent.answer) break;
      answers.push(intent.answer);
    }
    if (answers.length === request.answers.length) return request;
    const confirmed = { ...request, answers, current: answers.length };
    this.originals.set(confirmed, request);
    return confirmed;
  }

  unsettled(session: RequestSession): "pending" | "unknown" | undefined {
    const request = session.request;
    if (!request) return;
    const entries = this.intents.get(this.key(session, request));
    for (const intent of entries?.values() ?? [])
      if (intent.state === "pending" || intent.state === "unknown") return intent.state;
  }

  project<T extends RequestSession>(session: T): T {
    const request = this.authoritativeRequest(session);
    const source = request === session.request ? session : { ...session, request };
    if (!request || request.kind !== "question") return session;
    const intents = this.intents.get(this.key(session, request));
    if (!intents) return source;
    const answers = [...request.answers];
    while (answers.length < request.questions.length) {
      const answer = intents.get(answers.length)?.answer;
      if (!answer) break;
      answers.push(answer);
    }
    if (answers.length === request.answers.length) return source;
    const projected = { ...request, answers, current: answers.length };
    this.originals.set(projected, this.originals.get(request) ?? request);
    return { ...session, request: projected };
  }

  /** Call only on authoritative reads, never on an optimistic cache projection. */
  observe(session: RequestSession) {
    const request = session.request;
    if (request?.kind !== "question" || request.answers.length === 0) return;
    const key = this.key(session, request);
    const intents = this.intents.get(key) ?? new Map<number, AnswerIntent>();
    let changed = false;
    for (const [index, answer] of request.answers.entries()) {
      const intent = intents.get(index);
      if (
        intent?.confirmed &&
        intent.state === "accepted" &&
        JSON.stringify(intent.answer) === JSON.stringify(answer)
      )
        continue;
      if (intent) {
        // The in-flight POST holds this object and must see the confirmation.
        intent.answer = answer;
        intent.confirmed = true;
        intent.state = "accepted";
      } else {
        intents.set(index, { answer, confirmed: true, state: "accepted" });
      }
      changed = true;
    }
    if (changed) {
      this.intents.set(key, intents);
      this.publish();
    }
  }

  consumed(session: RequestSession): boolean {
    const request = session.request;
    if (!request) return false;
    if (request.kind === "question") {
      const authoritative = this.authoritativeRequest(session);
      if (authoritative?.kind !== "question") return false;
      const entries = this.intents.get(this.key(session, request));
      let consumed = authoritative.answers.length;
      while (consumed < request.questions.length && entries?.has(consumed)) consumed += 1;
      return consumed >= request.questions.length;
    }
    return this.intents.has(this.key(session, request));
  }

  async submit(
    session: RequestSession,
    body: SessionRequestAnswer,
    transport: () => Promise<Response>,
  ): Promise<Response | undefined> {
    const request = session.request;
    const id =
      "requestId" in body ? body.requestId : "menuId" in body ? body.menuId : body.challenge;
    if (!request || request.id !== id)
      throw new Error("Question changed. Refresh before answering.");
    const index = "questionIndex" in body ? body.questionIndex : 0;
    if (request.kind === "question" && (index < 0 || index >= request.questions.length))
      throw new Error("Question already answered. Refresh before answering again.");
    const key = this.key(session, request);
    const intents = this.intents.get(key) ?? new Map<number, AnswerIntent>();
    if (intents.has(index) || [...intents.values()].some((entry) => entry.state !== "accepted"))
      throw new AnswerOutcomeUnknown();
    const answer =
      "text" in body
        ? { kind: "text" as const, text: body.text }
        : "values" in body
          ? { kind: "options" as const, values: body.values }
          : "value" in body
            ? { kind: "option" as const, value: body.value }
            : undefined;
    const intent: AnswerIntent = { answer, confirmed: false, state: "pending" };
    intents.set(index, intent);
    this.intents.set(key, intents);
    this.publish();
    try {
      const response = await transport();
      // A newer authoritative read wins even when this older POST fails.
      if (intent.confirmed) return;
      let gone = response.status === 409 && request.kind !== "consent";
      if (response.status === 409 && request.kind === "consent") {
        try {
          const payload: unknown = await response.clone().json();
          gone =
            typeof payload === "object" &&
            payload !== null &&
            "reason" in payload &&
            ["superseded", "decided", "retired"].includes(String(payload.reason));
        } catch {
          /* An unreadable conflict does not confirm consent. */
        }
      }
      if (response.ok) {
        intent.state = "accepted";
        intent.confirmed = true;
      } else if (gone) {
        intent.state = "accepted";
        // A conflict consumes our index but does not confirm our submitted answer.
        intent.answer = undefined;
      } else if (response.status >= 400 && response.status < 500) {
        intents.delete(index);
        if (intents.size === 0) this.intents.delete(key);
      } else {
        intent.state = "unknown";
        throw new AnswerOutcomeUnknown();
      }
      return response;
    } catch (error) {
      if (intent.confirmed) return;
      intent.state = "unknown";
      throw error instanceof AnswerOutcomeUnknown ? error : new AnswerOutcomeUnknown();
    } finally {
      this.publish();
    }
  }
}

export const requestAnswers = new RequestAnswers();

export function canOpenRequest(session: DashboardSession): boolean {
  return (
    session.state === "needs_input" &&
    Boolean(session.request || session.requestNeedsDetail) &&
    !requestAnswers.consumed(session) &&
    !requestAnswers.unsettled(session)
  );
}
