import { expect, it, vi } from "vitest";
import {
  advanceTaskDispatchAuthorization,
  type TaskDispatchAuthObservation,
} from "../../src/task-dispatch-authorization.js";
import type {
  TaskDispatchAuthorization,
  TaskDispatchAuthRoute,
  TaskDispatchPublication,
} from "../../src/task-queue-store.js";

const publication: TaskDispatchPublication = {
  runId: "fixture-run",
  project: "demo",
  taskId: "1",
  sessionId: "demo-session",
  fresh: false,
  envelope: "queued envelope",
};
const local: TaskDispatchAuthRoute = { provider: "codex", accountId: null };
const hosted = {
  ...local,
  lease: {
    url: "http://127.0.0.1:31337",
    id: "lease_00000000000000000000000000000000",
    ownerDir: "/isolated/owner",
  },
} satisfies TaskDispatchAuthRoute;
const bound = {
  kind: "registered",
  auth: {
    provider: "codex",
    sessionId: publication.sessionId,
    mode: "auto",
    accountId: null,
    effectiveAccountId: "account",
    generation: 1,
    leaseUrl: hosted.lease.url,
  },
} satisfies TaskDispatchAuthObservation;

function fixture(initial = publication, route: TaskDispatchAuthRoute = hosted) {
  let row: TaskDispatchPublication | null = initial;
  let retryAt: number | undefined;
  const actions = {
    select: vi.fn(async () => route),
    register: vi.fn(
      async (_route: TaskDispatchAuthRoute): Promise<TaskDispatchAuthObservation> => ({
        kind: "unresolved",
      }),
    ),
    observe: vi.fn(
      async (_route: TaskDispatchAuthRoute): Promise<TaskDispatchAuthObservation> => ({
        kind: "unresolved",
      }),
    ),
    persist: vi.fn(
      async (
        exact: TaskDispatchPublication,
        authorization: TaskDispatchAuthorization | undefined,
        at?: number,
      ) => {
        if (row !== exact) return null;
        if (at !== undefined) retryAt = at;
        row = authorization ? { ...publication, authorization } : { ...publication };
        return row;
      },
    ),
    forget: vi.fn(),
    revoke: vi.fn(async (_exact: TaskDispatchPublication, _route: TaskDispatchAuthRoute) => true),
    finish: vi.fn(async (exact: TaskDispatchPublication) => {
      if (row !== exact) return false;
      row = null;
      return true;
    }),
  };
  return {
    actions,
    row: () => row,
    retryAt: () => retryAt,
    advance: () => {
      if (!row) throw new Error("Missing fixture publication");
      return advanceTaskDispatchAuthorization(row, actions);
    },
  };
}

it("holds a lost hosted POST on subsequent advances and after exact retirement", async () => {
  const f = fixture();
  expect(await f.advance()).toBeNull();
  const pending = f.row();
  expect(pending).toEqual({ ...publication, authorization: { kind: "binding", route: hosted } });
  expect(f.actions.persist.mock.invocationCallOrder[0]).toBeLessThan(
    f.actions.register.mock.invocationCallOrder[0] ?? 0,
  );
  // A later registration would appear to succeed. Recovery can only ask for
  // ordered evidence about the original; hosted observe supplies none.
  f.actions.register.mockResolvedValue(bound);
  expect(await f.advance()).toBeNull();
  expect(await f.advance()).toBeNull();
  expect(f.row()).toBe(pending);
  expect(f.actions.register).toHaveBeenCalledExactlyOnceWith(hosted);
  expect(f.actions.observe.mock.calls).toEqual([[hosted], [hosted]]);
  expect(f.actions.persist).toHaveBeenCalledTimes(1);

  const retiring = fixture({
    ...publication,
    authorization: {
      kind: "retiring",
      binding: { kind: "binding", route: hosted },
      reason: "checkout replaced",
    },
  });
  expect(await retiring.advance()).toBeNull();
  expect(retiring.actions.observe).toHaveBeenCalledExactlyOnceWith(hosted);
  expect(retiring.actions.register).not.toHaveBeenCalled();
  expect(retiring.actions.revoke).not.toHaveBeenCalled();
  expect(retiring.actions.persist).not.toHaveBeenCalled();
  expect(retiring.actions.finish).not.toHaveBeenCalled();
});

it("stores the original definite cooldown deadline when clearing its exact pending intent", async () => {
  const f = fixture();
  const retryAt = 123_000;
  f.actions.register.mockResolvedValueOnce({ kind: "cooldown", retryAt });
  expect(await f.advance()).toBeNull();
  expect(f.actions.persist.mock.calls).toEqual([
    [publication, { kind: "binding", route: hosted }],
    [{ ...publication, authorization: { kind: "binding", route: hosted } }, undefined, retryAt],
  ]);
  expect(f.actions.observe).not.toHaveBeenCalled();
  expect(f.row()).toEqual(publication);
  expect(f.retryAt()).toBe(retryAt);
  expect(f.actions.forget).toHaveBeenCalledOnce();
});

it("clears a local pending intent only after the observer settles it absent", async () => {
  const pending: TaskDispatchPublication = {
    ...publication,
    authorization: { kind: "binding", route: local },
  };
  const f = fixture(pending, local);
  expect(await f.advance()).toBeNull();
  expect(f.row()).toBe(pending);
  expect(f.actions.persist).not.toHaveBeenCalled();
  f.actions.observe.mockResolvedValueOnce({ kind: "absent" });
  expect(await f.advance()).toBeNull();
  expect(f.row()).toEqual(publication);
  expect(f.actions.persist).toHaveBeenCalledExactlyOnceWith(pending, undefined, undefined);
  expect(f.actions.register).not.toHaveBeenCalled();
  expect(f.actions.forget).toHaveBeenCalledOnce();
});

it("checkpoints the successful original registration on the selected route", async () => {
  const f = fixture();
  f.actions.register.mockResolvedValueOnce(bound);
  const expected = {
    ...publication,
    authorization: { kind: "managed", route: hosted, auth: bound.auth },
  };
  expect(await f.advance()).toEqual(expected);
  expect(f.actions.persist).toHaveBeenLastCalledWith(
    { ...publication, authorization: { kind: "binding", route: hosted } },
    expected.authorization,
  );
  expect(await f.advance()).toBe(f.row());
  expect(f.actions.register).toHaveBeenCalledExactlyOnceWith(hosted);
  expect(f.actions.observe).not.toHaveBeenCalled();
});

it("checkpoints a settled retiring registration and finishes only after exact revocation", async () => {
  const initial: TaskDispatchPublication = {
    ...publication,
    authorization: {
      kind: "retiring",
      binding: { kind: "binding", route: hosted },
      reason: "checkout replaced",
    },
  };
  const f = fixture(initial);
  f.actions.observe.mockResolvedValueOnce(bound);
  f.actions.revoke.mockResolvedValueOnce(false);
  expect(await f.advance()).toBeNull();
  const retiring = f.row();
  expect(retiring?.authorization).toEqual({
    kind: "retiring",
    binding: { kind: "managed", route: hosted, auth: bound.auth },
    reason: "checkout replaced",
  });
  expect(f.actions.finish).not.toHaveBeenCalled();
  expect(await f.advance()).toBeNull();
  expect(f.actions.revoke.mock.calls).toEqual([
    [retiring, hosted],
    [retiring, hosted],
  ]);
  expect(f.actions.finish).toHaveBeenCalledExactlyOnceWith(retiring);
  expect(f.row()).toBeNull();
  expect(f.actions.register).not.toHaveBeenCalled();
  expect(f.actions.observe).toHaveBeenCalledExactlyOnceWith(hosted);
});
