import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import type * as ReapModule from "../../src/sidecars/reap.js";
import type * as RuntimeTmuxModule from "../../src/runtime-tmux.js";
import type * as BuiltinsModule from "../../src/sidecars/builtins.js";
import type * as AgentProcessesModule from "../../src/agent-processes.js";
import type * as SessionServiceModule from "../../src/session-service.js";
import type * as ServerModule from "../../src/server.js";
import type * as Version from "../../src/version.js";
import type * as AgentExecutable from "../../src/agents/executable.js";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_OPERATIONS,
  DAEMON_OPERATIONS,
  describeDaemonOperations,
  getDaemonOperation,
  type DaemonOperationSummary,
} from "../../src/daemon-contracts.js";
import {
  contractFingerprint,
  interfaceFields,
  inventoryDaemonRoutes,
} from "../helpers/daemon-contract-coverage.js";
import { createTempDir, findFreePort } from "../helpers/common.js";
import { writeSession } from "../../src/metadata.js";
import { PageSourceSync } from "../../src/page-source.js";
import { startServer } from "../../src/server.js";
import { SESSION_STATES, type AgentName, type CronJobEditDraft } from "../../src/types.js";
import { parseTaskStatusRequest } from "../../src/task-status.js";

const source = (name: string) => readFile(new URL(`../../src/${name}`, import.meta.url), "utf8");

const externalEffects = vi.hoisted(() => ({
  calls: [] as string[],
  block(name: string): never {
    this.calls.push(name);
    throw new Error(`Router contract attempted external effect: ${name}`);
  },
}));

vi.mock("../../src/version.js", async (importOriginal) => {
  const actual = await importOriginal<typeof Version>();
  return { ...actual, getVersion: () => "0.0.0-contract" };
});
vi.mock("../../src/agents/executable.js", async (importOriginal) => {
  const actual = await importOriginal<typeof AgentExecutable>();
  return {
    ...actual,
    resolveAgentExecutable: (agent: AgentName) => ({
      command: actual.agentExecutableCommand(agent),
      path: null,
      source: "path" as const,
    }),
  };
});

// Review contract metadata when these parser/DTO implementations change; never regenerate blindly.
const reviewedFingerprints = {
  "server.ts": "ffacc6712241153e0d6d0c1c9b902bf41b45b47650f4ce31564819e4adff93fd",
  "types.ts": "80604f6b2f0a2d109ddaf0962ecc2c00b33cf6f7604482e327d491a8167dda5f",
  "cron-job-editor.ts": "5c4c9719a205b9529c3f79826ac5aee7b868012a0080a4c1135421b7b6aac14e",
  "session-service.ts": "5f4a336d4bbea7c2b19468e01c3e2daaa3d290dedc5d59b9e51ee0413ec5ed6c",
  "session-transitions.ts": "6ccce3dc70632e5fc8069e584a799e8b1e85f2b282318919fa77cb9f88de81e3",
  "session-slots.ts": "bd9d1602625a2efbefb780519fe73839feee3aad96a27dbbd9e433e71827657a",
  "task-status.ts": "dfb57d1f2815d093e27988133f140b1d398bd39cc70fd4dbbadb3a6ddb0371ab",
  "session-lifecycle.ts": "11ed4e84c26d589f92627e9d09fc89141f273ae99199a0263d6c2a3b49acb72c",
  "session-memory.ts": "1d06c2d904fa46b95ef8bed971c5767fad76663482f22822f9a541b345f161ff",
  "shared-memory.ts": "f5804ebc0592f40c37cf30a1545d88b37075cd6e7e63b3c9e1817bf42c93de67",
  "wake-schedule.ts": "9362828bd94ab5d691118c8ec3539cd1c0c96c97def38a3a7de4ac495deed0e8",
  "agents/models.ts": "0ea72b5d8bfe02bb9f1cebb5d816091acdfa4ee579c9f441d1bda73c35bf8480",
  "todo.ts": "b54a89a63ef91ba0d98c190d2c7253cb28e5b9bd66df35a56ce7e7f62fce3f81",
  "auto-ping.ts": "11ce2c85526d9fad940a4d15cd6564982b2ae34d25ff26bb9138cd81b1f65ccf",
  "review-interface.ts": "3cd868f605946f29e66e96b0721adddebd9b2783a9101924d8ec489a1e37122b",
  "review-interface-consent.ts": "67ca49850496ab67c9068edbcc44a6746bda1c08f97124619ffb3b5d98d09144",
};

// Holds PageSourceSync.attempt on the bound source's lstat, after it publishes "syncing".
const sourceGate = vi.hoisted(() => ({
  path: undefined as string | undefined,
  held: Promise.resolve(),
  reached: () => {},
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  const lstat = (async (...args: Parameters<typeof actual.lstat>) => {
    if (sourceGate.path !== undefined && String(args[0]) === sourceGate.path) {
      sourceGate.reached();
      await sourceGate.held;
    }
    return actual.lstat(...args);
  }) as typeof actual.lstat;
  return { ...actual, lstat, default: { ...actual, lstat } };
});

vi.mock("../../src/sidecars/reap.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ReapModule>();
  const forbidden = async (): Promise<never> => {
    throw new Error("MCP fixture forbids process control");
  };
  return {
    ...actual,
    snapshotProcesses: async (): Promise<ReapModule.ProcSnapshot> => ({
      ok: true,
      byPid: new Map(),
      byPgid: new Map(),
    }),
    sweepSidecars: async () => ({ supported: true, leaked: [], reaped: [] }),
    findLeakedSidecarTrees: async () => ({ supported: true, leaked: [] }),
    readProcessStarttime: async () => null,
    readLiveProcessStarttime: async () => null,
    reapRecordedIdentity: forbidden,
    reapRecordedPortDaemon: forbidden,
    reapSidecarPane: forbidden,
    signalSidecarPane: forbidden,
    confirmReaps: async (pendings) => {
      if (pendings.length) throw new Error("MCP fixture forbids reap confirmation");
      return [];
    },
    killTree: () => {
      throw new Error("MCP fixture forbids process signals");
    },
  } satisfies typeof actual;
});

vi.mock("../../src/runtime-tmux.js", async (importOriginal) => {
  const actual = await importOriginal<typeof RuntimeTmuxModule>();
  const forbidden = async (): Promise<never> => {
    throw new Error("MCP fixture forbids tmux control");
  };
  return {
    ...actual,
    listTmuxSessionNames: async () => new Set<string>(),
    refreshTmuxFleetSnapshot: async () => {},
    tmuxSessionExists: async () => false,
    sidecarTmuxAlive: async () => false,
    getTmuxSessionPresence: async () => ({ present: false, unresponsive: false }),
    getSidecarTmuxPresence: async () => ({ present: false, unresponsive: false }),
    getTmuxPanePresence: async () => ({ dead: true, unresponsive: false }),
    tmuxPaneDead: async () => true,
    getTmuxSessionActivity: async () => null,
    getTmuxPanePid: async () => null,
    lookupTmuxPanePid: async () => ({ status: "ok", panePid: null, paneDead: true }),
    lookupTmuxSessionPanePids: async () => ({ status: "ok", panePids: [] }),
    getFleetSessionRssBytes: async () => new Map<string, number>(),
    probeTmuxProcessMatch: async () => ({
      alive: false,
      matchedByName: false,
      unresponsive: false,
    }),
    isProcessRunningInTmux: async () => false,
    readTmuxServerPid: async () => ({ status: "absent" }),
    captureTmuxPane: async () => null,
    captureTmuxPaneOrEmpty: async () => "",
    killTmuxSession: async () => externalEffects.block("killTmuxSession"),
    killTmuxSessionTree: forbidden,
    createTmuxSession: async () => externalEffects.block("createTmuxSession"),
    createTmuxCommandSession: async () => externalEffects.block("createTmuxCommandSession"),
    createTmuxSidecarSession: async () => externalEffects.block("createTmuxSidecarSession"),
    sendSensitiveMessageToTmux: forbidden,
    sendInterruptKeysToTmux: forbidden,
    sendMessageToTmux: async () => externalEffects.block("sendMessageToTmux"),
    sendSubmitKeyToTmux: forbidden,
    sendMenuSelectionKeys: forbidden,
    waitForTmuxReady: forbidden,
  } satisfies typeof actual;
});

vi.mock("../../src/sidecars/builtins.js", async (importOriginal) => {
  const actual = await importOriginal<typeof BuiltinsModule>();
  return {
    ...actual,
    BUILTIN_SIDECARS: Object.fromEntries(
      Object.entries(actual.BUILTIN_SIDECARS).map(([name, definition]) => [
        name,
        { ...definition, sweepLeaked: async () => 0 },
      ]),
    ),
  } satisfies typeof actual;
});

vi.mock("../../src/agent-processes.js", async (importOriginal) => {
  const actual = await importOriginal<typeof AgentProcessesModule>();
  const forbidden = async (): Promise<never> => {
    throw new Error("MCP fixture forbids foreign agent processes");
  };
  return {
    ...actual,
    listDetachedSessionOwners: async () => ({ status: "ok", sessionIds: [] }),
    findForeignAgentProcessesForSession: async () => ({ status: "ok", pids: [] }),
    capturePaneAgentProcesses: forbidden,
    captureAgentProcessesForLaunch: forbidden,
    terminateAgentProcesses: async () => externalEffects.block("terminateAgentProcesses"),
    terminateDetachedSessionProcesses: async () =>
      externalEffects.block("terminateDetachedSessionProcesses"),
    scanUnownedAgentProcesses: forbidden,
    checkAgentProcessOwnership: forbidden,
  } satisfies typeof actual;
});

const fixtureIsolation = vi.hoisted(() => {
  type RawService = SessionServiceModule.SessionService;
  type FixtureServer = Awaited<ReturnType<typeof ServerModule.startServer>>;
  type GuardMethod = "spawn" | "sendWithAttempt" | "deliverPrepared";
  type GuardView = Record<GuardMethod, (...args: never[]) => Promise<unknown>> & {
    scheduledWakeMonitorRunning: boolean;
  };
  interface GuardRecord {
    service: RawService;
    view: GuardView;
    originals: Record<GuardMethod, PropertyDescriptor | undefined>;
    guards: Record<GuardMethod, () => Promise<never>>;
    counters: Record<GuardMethod, number>;
    expectedBlockedSend: 0 | 1;
    stop: (() => Promise<void>) | null;
  }
  const methods = ["spawn", "sendWithAttempt", "deliverPrepared"] as const;
  const registry = new Map<RawService, GuardRecord>();
  const verify = (record: GuardRecord): void => {
    for (const name of methods) {
      const descriptor = Object.getOwnPropertyDescriptor(record.service, name);
      if (
        record.originals[name] ||
        !descriptor ||
        descriptor.value !== record.guards[name] ||
        descriptor.writable !== false ||
        descriptor.configurable !== true ||
        descriptor.enumerable !== false
      ) {
        throw new Error("MCP fixture guard descriptor changed");
      }
    }
  };
  return {
    methods,
    registry,
    verify,
    install(service: RawService): void {
      if (registry.has(service)) throw new Error("Duplicate MCP raw fixture");
      const view = service as unknown as GuardView;
      const originals = {
        spawn: Object.getOwnPropertyDescriptor(service, "spawn"),
        sendWithAttempt: Object.getOwnPropertyDescriptor(service, "sendWithAttempt"),
        deliverPrepared: Object.getOwnPropertyDescriptor(service, "deliverPrepared"),
      };
      const counters = { spawn: 0, sendWithAttempt: 0, deliverPrepared: 0 };
      const guards = {
        spawn: (): Promise<never> => {
          counters.spawn++;
          return Promise.reject(new Error("MCP fixture rejects spawn"));
        },
        sendWithAttempt: (): Promise<never> => {
          counters.sendWithAttempt++;
          return Promise.reject(new Error("MCP fixture rejects scheduled send"));
        },
        deliverPrepared: (): Promise<never> => {
          counters.deliverPrepared++;
          return Promise.reject(new Error("MCP fixture rejects prepared delivery"));
        },
      };
      registry.set(service, {
        service,
        view,
        originals,
        guards,
        counters,
        expectedBlockedSend: 0,
        stop: null,
      });
      for (const name of methods) {
        if (originals[name] || typeof view[name] !== "function") {
          throw new Error("Unexpected MCP fixture method descriptor");
        }
      }
      for (const name of methods) {
        Object.defineProperty(service, name, {
          value: guards[name],
          writable: false,
          configurable: true,
          enumerable: false,
        });
      }
    },
    associate(server: FixtureServer): void {
      const record = registry.get(server);
      if (!record || record.service !== server || record.stop !== null) {
        throw new Error("MCP fixture constructor record missing or duplicated");
      }
      verify(record);
      if (typeof server.stop !== "function") throw new Error("MCP real stop missing");
      record.stop = server.stop.bind(server);
    },
  };
});

vi.mock("../../src/session-service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof SessionServiceModule>();
  return {
    ...actual,
    SessionService: class extends actual.SessionService {
      constructor(...args: ConstructorParameters<typeof actual.SessionService>) {
        super(...args);
        fixtureIsolation.install(this);
      }

      override async recoverManagedAuthorization(): Promise<void> {}
    },
  } satisfies typeof actual;
});

afterEach(async () => {
  sourceGate.path = undefined;
  for (const record of fixtureIsolation.registry.values()) {
    if (record.stop === null) throw new Error("MCP startup failed before real stop attachment");
    await record.stop();
  }
  const deadline = Date.now() + 5_000;
  while (
    [...fixtureIsolation.registry.values()].some(
      (record) => record.view.scheduledWakeMonitorRunning !== false,
    )
  ) {
    if (Date.now() >= deadline) throw new Error("MCP scheduled wake monitor did not drain");
    await sleep(10);
  }
  const failures: unknown[] = [];
  try {
    vi.restoreAllMocks();
    for (const record of fixtureIsolation.registry.values()) {
      fixtureIsolation.verify(record);
      console.info("MCP fixture rejected attempts", { ...record.counters });
      expect(record.counters).toEqual({
        spawn: 0,
        sendWithAttempt: record.expectedBlockedSend,
        deliverPrepared: 0,
      });
    }
    expect(externalEffects.calls).toEqual([]);
  } catch (error) {
    failures.push(error);
  } finally {
    externalEffects.calls.length = 0;
    for (const [service, record] of fixtureIsolation.registry) {
      for (const name of fixtureIsolation.methods) {
        try {
          const original = record.originals[name];
          if (original) Object.defineProperty(service, name, original);
          else if (!Reflect.deleteProperty(service, name))
            failures.push(new Error("MCP shadow retirement failed"));
        } catch (error) {
          failures.push(error);
        }
      }
      fixtureIsolation.registry.delete(service);
    }
  }
  if (failures.length) throw new AggregateError(failures, "MCP fixture teardown failed");
});

describe("daemon MCP operation contracts", () => {
  it("covers every concrete imperative dispatch branch with no duplicates", async () => {
    const routes = inventoryDaemonRoutes(await source("server.ts"));
    const contracts = DAEMON_OPERATIONS.map(
      (entry) =>
        `${entry.method} ${entry.path.replace(/\{([^}]+)\}/g, (_match, name: string) => (entry.catchAllPathParams?.includes(name) ? "{*}" : "{}"))}`,
    ).sort();
    expect(routes).toHaveLength(129);
    expect(contracts).toEqual(routes);
    expect(new Set(DAEMON_OPERATIONS.map((entry) => entry.operationId)).size).toBe(129);
    expect(getDaemonOperation("issue_auth_lease")).toBeUndefined();
    expect(getDaemonOperation("release_auth_lease")).toBeUndefined();
    expect(
      DAEMON_OPERATIONS.filter((entry) => entry.agentHidden)
        .map((entry) => entry.operationId)
        .sort(),
    ).toEqual(["issue_auth_lease", "release_auth_lease"]);
    expect(getDaemonOperation("get_latest_snapshots_by_link")?.query).toContainEqual(
      expect.objectContaining({ name: "link", type: "string[]", required: true }),
    );
    expect(getDaemonOperation("list_closeouts")?.query).toContainEqual(
      expect.objectContaining({ name: "link", type: "string[]", required: true }),
    );
    expect(getDaemonOperation("get_closeout_file")?.catchAllPathParams).toEqual(["path"]);
    for (const id of ["get_closeout", "get_closeout_file"])
      expect(getDaemonOperation(id)?.query).toContainEqual(
        expect.objectContaining({ name: "version", type: "integer", required: false }),
      );
    expect(getDaemonOperation("spawn_session")?.path).toBe("/sessions");
    expect(getDaemonOperation("list_sessions")?.query).toContainEqual(
      expect.objectContaining({ name: "link", type: "string[]", required: false }),
    );
    expect(getDaemonOperation("list_session_transitions")?.path).toBe("/sessions/transitions");
    expect(getDaemonOperation("spawn_background_session")?.path).toBe("/sessions/background");
    expect(getDaemonOperation("missing")).toBeUndefined();
    expect(getDaemonOperation("get_source_info")?.query).toContainEqual(
      expect.objectContaining({ name: "diagnostics", type: '"1"', required: false }),
    );
    expect(getDaemonOperation("get_source_info")?.responses[0]?.description).toContain(
      "SourceInfoDiagnostics when diagnostics=1",
    );
  });

  it.each(Object.entries(reviewedFingerprints))(
    "pins reviewed parser and referenced DTO AST: %s",
    async (name, fingerprint) => {
      expect(
        contractFingerprint(await source(name)),
        `Review daemon-contracts.ts against ${name} before updating this fingerprint`,
      ).toBe(fingerprint);
    },
  );

  it("exposes optional state provenance through session detail and list contracts", async () => {
    const types = await source("types.ts");
    const parsed = ts.createSourceFile("types.ts", types, ts.ScriptTarget.Latest, true);
    for (const dto of ["SessionView", "DashboardSessionView"]) {
      const declaration = parsed.statements.find(
        (node): node is ts.InterfaceDeclaration =>
          ts.isInterfaceDeclaration(node) && node.name.text === dto,
      );
      const provenance = declaration?.members.find(
        (member): member is ts.PropertySignature =>
          ts.isPropertySignature(member) && member.name.getText(parsed) === "stateSource",
      );
      expect(provenance?.questionToken, dto).toBeDefined();
      expect(provenance?.type?.getText(parsed), dto).toBe("StateSource");
    }
    expect(getDaemonOperation("get_session")?.responses[0]?.description).toBe("SessionView");
    expect(getDaemonOperation("list_sessions")?.responses[0]?.description).toBe(
      "SessionListView[]; x-spur-lifecycle-instance-id header",
    );
    expect(getDaemonOperation("list_sessions")?.query).toContainEqual(
      expect.objectContaining({ name: "view", type: '"full"|"dashboard"', required: false }),
    );
  });

  it("detects route additions, DTO additions and parser behavior changes", async () => {
    const server = await source("server.ts");
    const routeMutation = server.replace(
      'if (method === "GET" && path === "/info")',
      'if (method === "GET" && path === "/info-new")',
    );
    expect(inventoryDaemonRoutes(routeMutation)).not.toEqual(inventoryDaemonRoutes(server));
    const types = await source("types.ts");
    const dtoMutation = types.replace(
      "export interface SpawnSessionRequest {",
      "export interface SpawnSessionRequest { newField?: string;",
    );
    expect(contractFingerprint(dtoMutation)).not.toBe(contractFingerprint(types));
    expect(interfaceFields(dtoMutation, "SpawnSessionRequest")).toContainEqual({
      name: "newField",
      required: false,
    });
    const parserMutation = server.replace(
      'throw new Error("Unsupported ToDo action")',
      'throw new Error("Changed ToDo policy")',
    );
    expect(parserMutation).not.toBe(server);
    expect(contractFingerprint(parserMutation)).not.toBe(contractFingerprint(server));
    expect(contractFingerprint(`// comment\n${server}`)).toBe(contractFingerprint(server));
  });

  it("describes the task-status boundary without granting an MCP agent identity", async () => {
    const read = getDaemonOperation("get_task_status");
    const write = getDaemonOperation("set_task_status");
    expect(read).toMatchObject({
      method: "GET",
      path: "/sessions/{sessionId}/task-status",
      pathParams: ["sessionId"],
      body: null,
    });
    expect(write).toMatchObject({
      method: "POST",
      path: read?.path,
      pathParams: ["sessionId"],
      body: { type: "TaskStatusRequest" },
    });
    expect(write?.summary).toContain("403 task_status_forbidden");
    const types = await source("types.ts");
    for (const { name } of interfaceFields(types, "TaskStatusView")) {
      expect(read?.responses[0]?.description).toContain(name);
      expect(write?.responses[0]?.description).toContain(name);
    }
    for (const state of ["completed", "needs_input", "clear"] as const) {
      expect(write?.body?.fields.find((entry) => entry.name === "state")?.type).toContain(
        `"${state}"`,
      );
      for (const revision of [0, Number.MAX_SAFE_INTEGER]) {
        const body = { state, revision, agentLaunchId: "current-launch-id" };
        expect(parseTaskStatusRequest(body)).toEqual(body);
      }
    }
    for (const revision of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, "0", undefined]) {
      expect(() =>
        parseTaskStatusRequest({
          state: "completed",
          revision,
          agentLaunchId: "current-launch-id",
        }),
      ).toThrow();
    }
    for (const state of ["done", "working", "waiting", undefined]) {
      expect(() =>
        parseTaskStatusRequest({ state, revision: 0, agentLaunchId: "current-launch-id" }),
      ).toThrow();
    }
    for (const name of ["state", "revision", "agentLaunchId"]) {
      expect(write?.body?.fields).toContainEqual(expect.objectContaining({ name, required: true }));
    }
    for (const id of ["subscribe_session_states", "spawn_session", "spawn_background_session"]) {
      const stateField = getDaemonOperation(id)?.body?.fields.find(
        (entry) => entry.name === (id === "subscribe_session_states" ? "states" : "subscriptions"),
      );
      for (const state of SESSION_STATES) expect(stateField?.type).toContain(`"${state}"`);
    }
  });

  it("describes accepted spawn identities without changing the 201 response contract", () => {
    const foreground = getDaemonOperation("spawn_session");
    const background = getDaemonOperation("spawn_background_session");
    expect(foreground?.responses[0]).toMatchObject({ status: 201 });
    expect(foreground?.responses[0]?.description).toContain("spawning identity before launch");
    expect(foreground?.responses[0]?.description).toContain("Healthy foreground");
    expect(background?.responses[0]).toMatchObject({ status: 201 });
    expect(background?.responses[0]?.description).toContain("across daemon restart");
    expect(background?.responses[0]?.description).toContain("ownership remains held");
  });

  it("describes source binding, Page summary DTOs and protected static files", async () => {
    const update = getDaemonOperation("update_page_source");
    expect(update).toMatchObject({
      method: "PATCH",
      path: "/pages/{pageId}/source",
      pathParams: ["pageId"],
      pathParameters: [{ name: "pageId", required: true }],
      body: { type: "object", fields: [{ name: "path", type: "string|null", required: true }] },
    });
    expect(update?.responses.map((entry) => entry.status)).toEqual(
      expect.arrayContaining([200, 400, 404]),
    );
    expect(update?.examples).toEqual(
      expect.arrayContaining([
        { pathParams: { pageId: "example-pageId" }, body: { path: "/path/to/site" } },
        { pathParams: { pageId: "example-pageId" }, body: { path: null } },
      ]),
    );
    const create = getDaemonOperation("create_page");
    expect(create?.body?.fields).toContainEqual(
      expect.objectContaining({ name: "source", type: "{path:string}", required: false }),
    );
    const pages = await source("pages.ts");
    expect(create?.body?.fields.map((entry) => entry.name).sort()).toEqual(
      interfaceFields(pages, "CreatePageRequest")
        .map((entry) => entry.name)
        .sort(),
    );
    for (const id of ["list_pages", "create_page", "update_page_source"]) {
      const response = getDaemonOperation(id)?.responses[0]?.description;
      for (const field of [
        ...interfaceFields(pages, "PageConfig"),
        ...interfaceFields(pages, "PageSyncStatus"),
      ]) {
        expect(response, `${id}: ${field.name}`).toContain(field.name);
      }
      for (const name of ["id", "path", "url", "sync", "pending", "syncing", "synced", "error"])
        expect(response).toContain(name);
    }
    for (const name of ["dot paths", "data.sqlite*", "page.yaml", "_spur"]) {
      expect(getDaemonOperation("get_page_file")?.summary).toContain(name);
    }
  });

  it("fails closed on unfamiliar dispatch/matcher syntax", async () => {
    const server = await source("server.ts");
    expect(() =>
      inventoryDaemonRoutes(
        server.replace(
          'method === "GET" && path === "/info"',
          'method == "GET" && path === "/info"',
        ),
      ),
    ).toThrow("Unknown method predicate");
    expect(() =>
      inventoryDaemonRoutes(server.replace('path === "/info"', 'path.startsWith("/info")')),
    ).toThrow("Unknown dispatch predicate");
    expect(() =>
      inventoryDaemonRoutes(
        server.replace(
          "const sessionId = path.match(/^\\/sessions\\/([^/]+)$/)?.[1]",
          "const sessionId = path.match(/^\\/sessions\\/(foo)?$/)?.[1]",
        ),
      ),
    ).toThrow("Unknown route regex syntax");
    expect(() => inventoryDaemonRoutes("const broken =")).toThrow("syntactically invalid");
  });

  it("inventories every combined method once without counting nested body parsing", () => {
    expect(
      inventoryDaemonRoutes(`const handleRequest = () => {
      if ((method === "GET" || method === "PATCH") && path === "/edit") {
        if (method === "PATCH") readBody();
      }
    };`),
    ).toEqual(["GET /edit", "PATCH /edit"]);
  });

  it.each([
    'if (method === "PATCH") readBody();',
    'if ((method === "GET" || path === "/edit")) dispatch();',
    'if ((method === "GET" || method == "PATCH") && path === "/edit") dispatch();',
    'if (method === "HEAD" && path === "/edit") dispatch();',
    'if (method === "GET" && path === "/edit") { if (method === "PATCH") readBody(); }',
    'if (method === "GET" && path === "/edit") { if (method === "GET" && path === "/hidden") dispatch(); }',
    'if ((method === "GET" || method === "PATCH") && path === "/edit") { if (method === "PATCH" && path.startsWith("/hidden")) dispatch(); }',
    'if ((method === "GET" || method === "PATCH") && path === "/edit") { if (method === "PATCH" && path !== "/edit") dispatch(); }',
  ])("rejects unproven method/dispatch refinements", (branch) => {
    expect(() => inventoryDaemonRoutes(`const handleRequest = () => { ${branch} };`)).toThrow(
      /Unknown/,
    );
  });

  it("rejects duplicate concrete routes in combined or separate dispatches", () => {
    expect(() =>
      inventoryDaemonRoutes(`const handleRequest = () => {
      if ((method === "GET" || method === "PATCH") && path === "/edit") dispatch();
      if (method === "PATCH" && path === "/edit") dispatchAgain();
    };`),
    ).toThrow("Duplicate daemon routes");
  });

  it("keeps all request DTO fields, including optional task/provider inputs", async () => {
    const types = await source("types.ts");
    const mappings = [
      ["spawn_session", "SpawnSessionRequest"],
      ["spawn_background_session", "SpawnSessionRequest"],
      ["send_message", "SendMessageRequest"],
      ["restore_session", "RestoreSessionRequest"],
      ["reopen_session", "RestoreSessionRequest"],
      ["respawn_session", "RespawnSessionRequest"],
      ["handoff_session", "HandoffSessionRequest"],
      ["update_session_slots", "UpdateSessionSlotsRequest"],
      ["reply_to_source", "SourceReplyRequest"],
      ["create_project", "CreateProjectRequest"],
      ["update_project", "UpdateProjectRequest"],
      ["subscribe_session_states", "SubscribeSessionStatesRequest"],
      ["run_service", "RunServiceRequest"],
      ["start_sidecar", "StartSidecarRequest"],
      ["complete_session", "CompleteSessionRequest"],
      ["kill_session", "KillSessionRequest"],
      ["save_cron_job_draft", "CronJobEditUpdate"],
      ["write_snapshot", "WriteSnapshotRequest"],
      ["set_task_status", "TaskStatusRequest"],
    ] as const;
    for (const [id, dto] of mappings) {
      const actual = getDaemonOperation(id)?.body?.fields.map(({ name, required }) => ({
        name,
        required,
      }));
      expect(
        actual?.sort((a, b) => a.name.localeCompare(b.name)),
        id,
      ).toEqual(interfaceFields(types, dto).sort((a, b) => a.name.localeCompare(b.name)));
    }
    for (const id of [
      "spawn_session",
      "spawn_background_session",
      "send_message",
      "respawn_session",
    ]) {
      expect(
        getDaemonOperation(id)?.body?.fields.find((entry) => entry.name === "attachments")?.type,
      ).toContain("name:string,data:string");
    }
  });

  it("exposes interrupt send outcomes in the successful response contract", () => {
    const response = getDaemonOperation("send_message")?.responses.find(
      ({ status }) => status === 200,
    );
    for (const field of ["sendOutcome", "interrupted", "interrupt_guard", "no_interrupt"])
      expect(response?.description).toContain(field);
  });

  it("states idempotencyKey replay and conflict semantics on spawn and handoff contracts", () => {
    for (const id of ["spawn_session", "spawn_background_session", "handoff_session"]) {
      const description = getDaemonOperation(id)?.body?.fields.find(
        (entry) => entry.name === "idempotencyKey",
      )?.description;
      expect(description, id).toContain("replayed");
      expect(description, id).toContain("idempotency_key_conflict");
    }
  });

  it("states reuseWorkspaceSessionId closeout take in the spawn contracts", () => {
    for (const id of ["spawn_session", "spawn_background_session"]) {
      expect(
        getDaemonOperation(id)?.body?.fields.find(
          (entry) => entry.name === "reuseWorkspaceSessionId",
        )?.description,
        id,
      ).toContain("Takes closeout");
    }
  });

  it("describes the scoped Cron disk draft and save-and-reload contract", async () => {
    for (const operationId of ["get_cron_job_draft", "save_cron_job_draft"]) {
      const operation = getDaemonOperation(operationId);
      expect(operation?.path).toBe("/projects/cron/edit");
      expect(operation?.query.map(({ name, required }) => ({ name, required }))).toEqual([
        { name: "project", required: true },
        { name: "source", required: true },
        { name: "trigger", required: false },
      ]);
      expect(operation?.sources).toContain("v2/src/cron-job-editor.ts");
      expect(operation?.responses.map(({ status }) => status)).toContain(422);
    }
    const read = getDaemonOperation("get_cron_job_draft");
    expect(read?.method).toBe("GET");
    expect(read?.body).toBeNull();
    const save = getDaemonOperation("save_cron_job_draft");
    expect(save?.method).toBe("PATCH");
    expect(save?.body?.fields).toContainEqual(
      expect.objectContaining({ name: "enabled", type: "boolean", required: false }),
    );
    const definitions = save?.body?.definitions;
    if (!definitions) throw new Error("Missing editor block contract");
    expect(interfaceFields(definitions, "CronJobEditBlock")).toEqual(
      interfaceFields(await source("types.ts"), "CronJobEditBlock"),
    );
    for (const key of ["agent", "model", "reasoningEffort"]) {
      expect(definitions).toMatch(new RegExp(`${key}: [^;]+\\|null;`));
    }
    expect(save?.responses.find(({ status }) => status === 200)?.description).toContain(
      'activation:"applied"|"failed"',
    );
    expect(save?.sources).toContain("v2/src/server.ts");
  });

  it("states allowedTriggers omit and empty-array semantics in the spawn contracts", () => {
    for (const operationId of ["spawn_session", "spawn_background_session"]) {
      const description = getDaemonOperation(operationId)?.body?.fields.find(
        ({ name }) => name === "allowedTriggers",
      )?.description;
      expect(description, operationId).toContain("Omit to allow all");
      expect(description, operationId).toContain("[] blocks every send trigger");
    }
  });

  it("exposes optional explicit PR alert ownership only on native spawn contracts", () => {
    for (const operationId of ["spawn_session", "spawn_background_session"]) {
      expect(
        getDaemonOperation(operationId)?.body?.fields.find(({ name }) => name === "prAlertOwner"),
      ).toMatchObject({ name: "prAlertOwner", type: "boolean", required: false });
    }
    expect(
      getDaemonOperation("respawn_session")?.body?.fields.some(
        ({ name }) => name === "prAlertOwner",
      ),
    ).toBe(false);
  });

  it("provides examples, path/query/body metadata, errors and source references for every operation", () => {
    for (const entry of DAEMON_OPERATIONS) {
      expect(entry.summary.length, entry.operationId).toBeGreaterThan(12);
      expect(entry.sources).toContain("v2/src/server.ts");
      expect(entry.responses.some((response) => response.status >= 400)).toBe(true);
      expect(entry.examples.length > 0, entry.operationId).toBe(entry.agentHidden !== true);
      for (const example of entry.examples) {
        expect(Object.keys(example.pathParams ?? {}).sort()).toEqual([...entry.pathParams].sort());
        const requiredFields =
          entry.body?.fields.filter((entry) => entry.required).map((entry) => entry.name) ?? [];
        for (const name of requiredFields)
          expect(example.body, `${entry.operationId}: ${name}`).toHaveProperty(name);
        for (const name of Object.keys(example.query ?? {}))
          expect(entry.query.map((entry) => entry.name)).toContain(name);
        for (const query of entry.query.filter((entry) => entry.required))
          expect(example.query).toHaveProperty(query.name);
      }
      for (const contractField of [...entry.query, ...(entry.body?.fields ?? [])]) {
        expect(contractField.type).not.toBe("");
        expect(contractField.description).not.toBe("");
      }
    }
  });

  it("pages discovery without gaps and returns requested contract details", () => {
    const ids: string[] = [];
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const page: {
        operations: readonly DaemonOperationSummary[];
        total: number;
        nextOffset?: number;
      } = describeDaemonOperations({ offset, limit: 7 });
      ids.push(...page.operations.map((entry) => entry.operationId));
      expect(page.total).toBe(127);
      expect(
        page.operations.every(
          (entry) => Object.keys(entry).sort().join(",") === "method,operationId,path,summary",
        ),
      ).toBe(true);
      offset = page.nextOffset;
    }
    expect(ids).toEqual(AGENT_OPERATIONS.map((entry) => entry.operationId));
    expect(
      describeDaemonOperations({ operationId: "wake_session" }).operations[0]?.body?.modes,
    ).toHaveLength(5);
    expect(() => describeDaemonOperations({ operationId: "unknown" })).toThrow(
      "Unknown daemon operation",
    );
    for (const options of [{ offset: -1 }, { offset: 1.5 }, { limit: 0 }, { limit: 51 }])
      expect(() => describeDaemonOperations(options)).toThrow("Operation offset");
  });
});

describe("catalog examples at the real daemon router", () => {
  async function fixture(cron = false) {
    const root = await createTempDir("spur-mcp-contract-");
    const repo = join(root, "repo");
    await mkdir(repo);
    const configPath = join(root, "spur.yaml");
    const port = await findFreePort();
    const dataDir = join(root, "data");
    await writeFile(
      configPath,
      `server:\n  host: 127.0.0.1\n  port: ${port}\ndataDir: ${dataDir}\nautoUpdate: false\nauthRotation:\n  switchAuth: true\nworktreeDir: ${join(root, "worktrees")}\nprojects:\n  test:\n    path: ${repo}\n${cron ? "    sources:\n      nightly: {type: cron, schedule: '0 0 1 1 *', runOnStart: false}\n    triggers:\n      audit:\n        source: nightly\n        event: cron:tick\n        spawn: {prompt: inspect tasks}\n" : ""}`,
    );
    writeSession(dataDir, {
      id: "test-contract",
      project: "test",
      agent: "codex",
      prompt: "Contract verification",
      branch: "feature/contract",
      worktree: false,
      worktreePath: repo,
      tmuxSession: "test-contract",
      launchCommand: "codex",
      status: "stopped",
      createdAt: "2026-10-17T00:00:00.000Z",
      updatedAt: "2026-10-17T00:00:00.000Z",
      slots: { links: [{ label: "pr", url: "https://example.com/pull/42" }] },
    });
    const server = await startServer(configPath, { info: () => undefined, warn: () => undefined });
    fixtureIsolation.associate(server);
    const request = (
      operationId: string,
      requestBody?: unknown,
      params: Record<string, string> = {},
      query: Record<string, string> = {},
    ) => {
      const operation = getDaemonOperation(operationId);
      if (!operation) throw new Error(`Unknown example ${operationId}`);
      const values = { sessionId: "test-contract", scope: "task", key: "contract", ...params };
      let path = operation.path.replace(/\{([^}]+)\}/g, (_match, name: string) => {
        const value = values[name as keyof typeof values];
        if (!value) throw new Error(`Missing example path value: ${name}`);
        return encodeURIComponent(value);
      });
      const search = new URLSearchParams(query);
      if (search.size) path += `?${search}`;
      return fetch(`http://127.0.0.1:${port}${path}`, {
        method: operation.method,
        headers: { "content-type": "application/json", "x-spur-origin": "mcp" },
        ...(requestBody !== undefined ? { body: JSON.stringify(requestBody) } : {}),
      });
    };
    return { server, request, configPath };
  }

  it("keeps agent delivery blocked after restoring spies", async () => {
    const { server } = await fixture();
    try {
      const record = fixtureIsolation.registry.get(server);
      if (!record) throw new Error("MCP adversarial fixture record missing");
      expect(record.counters).toEqual({ spawn: 0, sendWithAttempt: 0, deliverPrepared: 0 });
      record.expectedBlockedSend = 1;
      vi.restoreAllMocks();
      await expect(
        server.send("test-contract", { message: "Must not reach an agent", queue: false }),
      ).rejects.toThrow(/^MCP fixture rejects scheduled send$/);
      expect(record.counters).toEqual({ spawn: 0, sendWithAttempt: 1, deliverPrepared: 0 });
    } finally {
      await server.stop();
    }
  });

  it("keeps default source info and exposes only opt-in routing diagnostics", async () => {
    const { server, request } = await fixture();
    try {
      const normal = await request("get_source_info");
      expect(normal.status).toBe(200);
      expect(await normal.json()).toEqual({ sessionId: "test-contract", source: null });
      const diagnostic = await request("get_source_info", undefined, {}, { diagnostics: "1" });
      expect(diagnostic.status).toBe(200);
      const body: unknown = await diagnostic.json();
      expect(body).toEqual({
        provenance: "none",
        projectConfigured: true,
        sourcePresent: false,
        sourceType: "absent",
        chatIdConfigured: false,
        forum: false,
        bindingValid: false,
        bindingRejection: "no-retained-target",
        runtime: { version: server.info().version, buildId: server.info().buildId },
      });
      expect(JSON.stringify(body)).not.toMatch(
        /test-contract|"(?:sessionId|projectId|sourceId|chatId|messageThreadId|token)"/,
      );
      const missing = await request(
        "get_source_info",
        undefined,
        { sessionId: "private-missing" },
        { diagnostics: "1" },
      );
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({ error: "Session not found" });
    } finally {
      await server.stop();
    }
  });

  it("reads task status through catalog routing but retains the agent-only mutation guard", async () => {
    const { server, request } = await fixture();
    try {
      const read = await request("get_task_status");
      expect(read.status).toBe(200);
      expect(await read.json()).toEqual({ revision: 0 });
      for (const state of ["completed", "needs_input", "clear"]) {
        const write = await request("set_task_status", {
          state,
          revision: 0,
          agentLaunchId: "current-launch-id",
          callerSessionId: "test-contract",
          "x-spur-caller-session": "test-contract",
        });
        expect(write.status).toBe(403);
        expect(await write.json()).toMatchObject({ code: "task_status_forbidden" });
      }
      expect(await (await request("get_task_status")).json()).toEqual({ revision: 0 });
    } finally {
      await server.stop();
    }
  });

  it("writes and reads work snapshots through MCP operator rights", async () => {
    const { server, request } = await fixture();
    try {
      const written = await request("write_snapshot", { content: "# Now\nMCP" });
      expect(written.status).toBe(200);
      expect(await written.json()).toMatchObject({ version: 1, final: false });
      expect((await request("write_snapshot", { content: " " })).status).toBe(400);
      const latest = await request("get_snapshot", undefined, { version: "latest" });
      expect(latest.status).toBe(200);
      expect(await latest.json()).toMatchObject({
        version: 1,
        content: "# Now\nMCP",
        freshness: { activitySince: null, stale: false },
      });
      const list = await request("list_snapshots");
      expect(await list.json()).toMatchObject([{ version: 1 }]);
      const desc = await request("list_snapshots", undefined, {}, { order: "desc", limit: "1" });
      expect(await desc.json()).toMatchObject([{ version: 1 }]);
      const byLink = await request(
        "get_latest_snapshots_by_link",
        undefined,
        {},
        { link: "pr=https://example.com/pull/42", includeDone: "1" },
      );
      expect(byLink.status).toBe(200);
      expect(await byLink.json()).toMatchObject([
        {
          sessionId: "test-contract",
          status: "stopped",
          snapshot: { version: 1, done: [], freshness: { stale: false } },
        },
      ]);
      expect((await request("get_latest_snapshots_by_link")).status).toBe(400);
    } finally {
      await server.stop();
    }
  });

  it("lists forceQuota on the override routes and the human-only clear-limit operation", () => {
    for (const id of [
      "spawn_session",
      "spawn_background_session",
      "send_message",
      "restore_session",
      "reopen_session",
      "respawn_session",
    ]) {
      expect(
        getDaemonOperation(id)?.body?.fields.find((entry) => entry.name === "forceQuota")
          ?.description,
        id,
      ).toContain("403");
    }
    expect(getDaemonOperation("clear_auth_account_limit")).toMatchObject({
      method: "POST",
      path: "/auth-accounts/{accountId}/clear-limit",
    });
  });

  it("denies a usage limit override sent through the MCP operation catalog", async () => {
    const { server, request } = await fixture();
    try {
      const response = await request("clear_auth_account_limit", {}, { accountId: "work" });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        error: "Agent session cannot override a usage limit",
      });
    } finally {
      await server.stop();
    }
  });

  it("denies a force clear sent through the MCP operation catalog", async () => {
    const { server, request } = await fixture();
    try {
      const response = await request("clear_session_rate_limit", { force: true });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        error: "Agent session cannot clear a rate limit",
      });
    } finally {
      await server.stop();
    }
  });

  it("binds and detaches source through catalog requests and rejects malformed bodies without mutation", async () => {
    // Test owns the page-source cadence: start() is inert, checks fire via sync.reconcile().
    const start = vi.spyOn(PageSourceSync.prototype, "start").mockImplementation(() => undefined);
    const { server, request } = await fixture();
    expect(start).toHaveBeenCalledTimes(1);
    const sync = start.mock.contexts[0] as PageSourceSync;
    const pageId = "mcp-page";
    const params = { pageId };
    const path = join(server.config.dataDir, "missing-site");
    const pageDir = join(server.config.dataDir, "pages", pageId);
    const persisted = async () => ({
      config: createHash("sha256")
        .update(await readFile(join(pageDir, "page.yaml")))
        .digest("hex"),
      entries: (await readdir(pageDir)).sort(),
    });
    const malformed = [[], null, {}, { path: 1 }, { path: "relative" }, { path: `${path}\u0000` }];
    let release = () => {};
    try {
      expect((await request("create_page", { id: pageId })).status).toBe(201);
      const bound = await request("update_page_source", { path }, params);
      expect(bound.status).toBe(200);
      expect(await bound.json()).toMatchObject({
        id: pageId,
        url: `/p/${pageId}/`,
        source: { path },
        sync: { state: "error" },
      });
      const before = await persisted();
      for (const body of malformed) {
        expect((await request("update_page_source", body, params)).status).toBe(400);
        expect(await persisted()).toEqual(before);
        expect(await (await request("list_pages")).json()).toMatchObject({
          pages: [{ id: pageId, source: { path }, sync: { state: "error" } }],
        });
      }
      // Background check held mid-flight: list_pages reports "syncing"; a 400 neither resets
      // that status nor persists anything.
      sourceGate.held = new Promise<void>((resolve) => (release = resolve));
      const reached = new Promise<void>((resolve) => (sourceGate.reached = resolve));
      sourceGate.path = path;
      void sync.reconcile();
      await reached;
      expect(await (await request("list_pages")).json()).toMatchObject({
        pages: [{ id: pageId, source: { path }, sync: { state: "syncing" } }],
      });
      for (const body of malformed.slice(0, 4)) {
        expect((await request("update_page_source", body, params)).status).toBe(400);
        expect(await persisted()).toEqual(before);
        expect(await (await request("list_pages")).json()).toMatchObject({
          pages: [{ id: pageId, source: { path }, sync: { state: "syncing" } }],
        });
      }
      // A relative path may queue behind the held check; either way it is rejected.
      const relative = request("update_page_source", { path: "relative" }, params);
      release();
      expect((await relative).status).toBe(400);
      sourceGate.path = undefined;
      expect(await persisted()).toEqual(before);
      expect(await (await request("list_pages")).json()).toMatchObject({
        pages: [{ id: pageId, source: { path }, sync: { state: "error" } }],
      });
      expect((await request("update_page_source", { path }, { pageId: "missing" })).status).toBe(
        404,
      );
      const detached = await request("update_page_source", { path: null }, params);
      expect(detached.status).toBe(200);
      const detachedPage: unknown = await detached.json();
      expect(detachedPage).toMatchObject({ id: pageId, url: `/p/${pageId}/` });
      expect(detachedPage).not.toHaveProperty("source");
      expect(detachedPage).not.toHaveProperty("sync");
      const created = await request("create_page", { id: "sourced", source: { path } });
      expect(created.status).toBe(201);
      expect(await created.json()).toMatchObject({
        id: "sourced",
        source: { path },
        sync: { state: "error" },
      });
      for (const file of ["page.yaml", ".source-sync.json", "data.sqlite"]) {
        expect((await request("get_page_file", undefined, { pageId, path: file })).status).toBe(
          404,
        );
      }
    } finally {
      sourceGate.path = undefined;
      release();
      await server.stop();
    }
  });

  it("executes scoped Cron draft/save catalog requests and applies loaded settings without changing sessions", async () => {
    const { server, request, configPath } = await fixture(true);
    const query = { project: "test", source: "nightly", trigger: "audit" };
    try {
      const sessionsBefore = await (await request("list_sessions")).json();
      const loadedBefore = structuredClone(server.config.projects["test"]);
      const read = await request("get_cron_job_draft", undefined, {}, query);
      expect(read.status).toBe(200);
      const draft = (await read.json()) as CronJobEditDraft;
      const body = {
        revision: draft.revision,
        schedule: "0 1 1 1 *",
        blocks: [
          { prompt: "Updated from operator MCP", agent: null, model: null, reasoningEffort: null },
        ],
      };
      const save = await request("save_cron_job_draft", body, {}, query);
      expect(save.status).toBe(200);
      expect(await save.json()).toMatchObject({
        saved: true,
        activation: "applied",
        blocks: body.blocks,
      });
      const reopened = (await (
        await request("get_cron_job_draft", undefined, {}, query)
      ).json()) as CronJobEditDraft;
      expect(reopened.revision).not.toBe(draft.revision);
      expect(reopened.blocks).toEqual(body.blocks);
      expect(await readFile(configPath, "utf8")).toContain("Updated from operator MCP");
      expect((await request("save_cron_job_draft", body, {}, query)).status).toBe(409);
      expect(
        (
          await request(
            "save_cron_job_draft",
            { ...body, revision: reopened.revision, schedule: "invalid" },
            {},
            query,
          )
        ).status,
      ).toBe(422);
      expect(server.config.projects["test"]).not.toEqual(loadedBefore);
      expect(server.config.projects["test"]?.sources["nightly"]).toMatchObject({
        schedule: "0 1 1 1 *",
        enabled: true,
      });
      const sourceQuery = { project: "test", source: "nightly" };
      const sourceResponse = await request("get_cron_job_draft", undefined, {}, sourceQuery);
      expect(sourceResponse.status).toBe(200);
      const sourceDraft = (await sourceResponse.json()) as CronJobEditDraft;
      expect(sourceDraft).toMatchObject({ enabled: true, blocks: [], sourceTriggerIds: ["audit"] });
      expect(sourceDraft).not.toHaveProperty("triggerId");
      const pause = await request(
        "save_cron_job_draft",
        {
          revision: sourceDraft.revision,
          schedule: sourceDraft.schedule,
          blocks: [],
          enabled: false,
        },
        {},
        sourceQuery,
      );
      expect(pause.status).toBe(200);
      expect(await pause.json()).toMatchObject({ enabled: false, activation: "applied" });
      expect(server.config.projects["test"]?.sources["nightly"]).toMatchObject({ enabled: false });
      expect(await (await request("list_sessions")).json()).toEqual(sessionsBefore);
    } finally {
      await server.stop();
    }
  });

  it("executes every ToDo variant and session/shared-memory writes through MCP operator rights", async () => {
    const { server, request } = await fixture();
    try {
      const add = async () => {
        const response = await request("mutate_todo", {
          action: "add",
          text: "Inspect contract",
          reason: "Task",
        });
        expect(response.status).toBe(200);
        const value: unknown = await response.json();
        if (
          !value ||
          typeof value !== "object" ||
          !("items" in value) ||
          !Array.isArray(value.items)
        )
          throw new Error("Missing task projection");
        const last: unknown = value.items.at(-1);
        if (!last || typeof last !== "object" || !("id" in last) || typeof last.id !== "string")
          throw new Error("Missing task item ID");
        expect(last).toMatchObject({ added: { actor: { kind: "human", origin: "mcp" } } });
        return last.id;
      };
      for (const action of ["complete", "cancel"] as const) {
        const itemId = await add();
        expect((await request("mutate_todo", { action, itemId, reason: "Verified" })).status).toBe(
          200,
        );
      }
      for (const blocker of ["human", "external"] as const) {
        const itemId = await add();
        expect(
          (
            await request("mutate_todo", {
              action: "hold",
              itemId,
              reason: "Await dependency",
              blocker,
              ...(blocker === "human" ? { requiredHumanAction: "Grant access" } : {}),
            })
          ).status,
        ).toBe(200);
        expect((await request("mutate_todo", { action: "resume", itemId })).status).toBe(200);
        expect(
          (await request("mutate_todo", { action: "complete", itemId, reason: "Verified" })).status,
        ).toBe(200);
      }
      for (const invalid of [
        { action: "add", text: "Task" },
        { action: "hold", itemId: "missing", reason: "Blocked", blocker: "human" },
        {
          action: "hold",
          itemId: "missing",
          reason: "Blocked",
          blocker: "external",
          requiredHumanAction: "Invalid",
        },
        { action: "resume", itemId: "missing", reason: "Unknown field" },
      ]) {
        expect((await request("mutate_todo", invalid)).status).toBe(400);
      }
      expect(
        (
          await request("set_session_memory", {
            body: "Decision",
            kind: "note",
            tags: ["contract"],
          })
        ).status,
      ).toBe(200);
      expect((await request("get_session_memory")).status).toBe(200);
      expect((await request("resolve_session_memory")).status).toBe(200);
      expect((await request("set_session_memory", { body: 42 })).status).toBe(400);
      expect(
        (await request("set_session_memory", { body: "Decision", kind: "other" })).status,
      ).toBe(400);
      for (const scope of ["task", "project", "global"]) {
        expect(
          (await request("set_shared_memory", { body: `Decision ${scope}` }, { scope })).status,
        ).toBe(200);
        const response = await request("get_shared_memory", undefined, { scope });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          scope,
          entry: { body: `Decision ${scope}` },
        });
        expect((await request("remove_shared_memory", undefined, { scope })).status).toBe(200);
      }
      expect((await request("set_shared_memory", { body: 42 })).status).toBe(400);
      for (const wake of [
        { delayMs: 60_000, message: "Continue" },
        { at: "2099-01-01T00:00:00.000Z", message: "Continue" },
        { intervalMs: 60_000, stopCondition: "Task complete", message: "Continue" },
        { dailyAt: ["09:00"], stopCondition: "Task complete", message: "Continue" },
      ])
        expect((await request("wake_session", wake)).status).toBe(200);
      expect(
        (await request("wake_session", { target: "daily", message: "Changed reminder" })).status,
      ).toBe(200);
      for (const invalid of [
        {},
        { intervalMs: 60_000 },
        { dailyAt: ["09:00"], stopCondition: "" },
        { dailyAt: ["25:00"], stopCondition: "Done" },
        { at: "2099-01-01", delayMs: 1 },
      ]) {
        // Domain wake validation uses daemon's existing 500 error mapping.
        const response = await request("wake_session", invalid);
        expect(response.status).toBe(500);
        expect(await response.json()).toHaveProperty("error");
      }
      expect(
        (
          await request("reply_to_source", {
            message: "Reply",
            buttons: [{ text: "", value: "x" }],
          })
        ).status,
      ).toBe(400);
    } finally {
      await server.stop();
    }
  });

  it("runs discriminator examples through actual router parsers before the service boundary", async () => {
    const { server, request } = await fixture();
    const accepted = new Error("accepted contract at service boundary");
    try {
      const cases = [
        {
          operationId: "spawn_session",
          method: "spawn",
          body: {
            project: "test",
            prompt: "Inspect",
            agent: "codex",
            model: "auto",
            reasoningEffort: "high",
            planMode: true,
            restrictWrites: false,
            allowedTriggers: ["example"],
            steps: ["true"],
            branch: "feature/example",
            overrides: { worktree: false, defaultBranch: "main" },
            slots: { links: [{ label: "task", url: "https://example.com/task" }] },
            selfDestruct: { enabled: false },
            bootstrap: false,
            claudeAccountId: "account",
            bareSpawnMessage: true,
            originalTaskPrompt: "Inspect",
            reuseWorkspaceSessionId: "source",
            configPath: "instance.yaml",
            preflightBatchId: "batch",
            attachments: [{ name: "input.txt", data: "aGVsbG8=" }],
          },
        },
        {
          operationId: "spawn_background_session",
          method: "spawnInBackground",
          body: { project: "test", prompt: "Inspect", agent: "codex" },
        },
        {
          operationId: "send_message",
          method: "send",
          body: {
            message: "Continue",
            queue: true,
            interrupt: true,
            attachments: [{ name: "input.txt", data: "aGVsbG8=" }],
          },
        },
        {
          operationId: "respawn_session",
          method: "respawn",
          body: {
            prompt: "Continue",
            agent: "codex",
            reasoningEffort: null,
            startupAttachmentIds: ["file"],
            forceKillSource: true,
            terminateSessionId: "old",
          },
        },
        {
          operationId: "handoff_session",
          method: "handoff",
          body: { agent: "codex", model: "auto", reasoningEffort: null, notes: "Continue" },
        },
        {
          operationId: "update_session_slots",
          method: "updateSlots",
          body: {
            title: "Task",
            source: "agent",
            setTitleIfAbsent: true,
            links: [{ label: "task", url: "https://example.com/task" }],
            unlinkLabels: ["old"],
            tags: ["feature"],
            untags: ["bug"],
          },
        },
        {
          operationId: "reply_to_source",
          method: "replyToSource",
          body: { message: "Choose", buttons: [{ text: "Continue", value: "continue" }] },
        },
        { operationId: "enable_source_poll", method: "enableSourcePoll", body: {} },
        {
          operationId: "run_service",
          method: "runService",
          body: { command: "pnpm dev", cwd: ".", port: 4321 },
        },
        {
          operationId: "preflight_project",
          method: "preflight",
          body: {
            prompt: "Inspect",
            agent: "codex",
            overrides: { worktree: false },
            preflightBatchId: "batch",
          },
        },
        {
          operationId: "wake_session",
          method: "scheduleWake",
          body: { delayMs: 60000, message: "Continue" },
        },
        {
          operationId: "wake_session",
          method: "updateWakeMessage",
          body: { target: "interval", message: "Updated" },
        },
        {
          operationId: "wake_session",
          method: "dispatchWake",
          body: { target: "scheduled", dispatch: true },
        },
        {
          operationId: "complete_session",
          method: "complete",
          body: { scope: "session", prAction: "leave_open" },
        },
        {
          operationId: "complete_session",
          method: "completeDesk",
          body: { scope: "desk", prAction: "leave_open" },
        },
        {
          operationId: "restore_session",
          method: "restore",
          body: { operationId: "contract-restore", force: true, overrideTokenBudget: true },
        },
        { operationId: "reopen_session", method: "reopen", body: { force: true } },
        {
          operationId: "kill_session",
          method: "kill",
          body: { force: true, prAction: "leave_open" },
        },
        {
          operationId: "start_sidecar",
          method: "startSidecar",
          body: { callerSidecarName: "parent", callerSidecarDepth: 0, clearPort: 4321 },
        },
        { operationId: "sweep_sidecars", method: "sweepSidecarProcesses", body: { reap: true } },
        {
          operationId: "subscribe_session_states",
          method: "subscribeToSessionStates",
          body: { targetSessionId: "other", states: ["waiting", "needs_input"] },
        },
      ] as const;
      for (const example of cases) {
        const spy = vi.spyOn(server, example.method).mockImplementation(() => {
          throw accepted;
        });
        const response = await request(example.operationId, example.body, {
          sidecarName: "example",
          serviceId: "web",
          projectId: "test",
        });
        expect(response.status, example.operationId).toBe(500);
        expect(await response.json()).toMatchObject({ error: accepted.message });
        expect(spy, example.operationId).toHaveBeenCalledOnce();
        if (
          example.operationId !== "enable_source_poll" &&
          example.operationId !== "sweep_sidecars"
        ) {
          expect(spy.mock.calls[0], example.operationId).toEqual(
            expect.arrayContaining([expect.objectContaining(example.body)]),
          );
        }
        spy.mockRestore();
      }
      const invalid = [
        { id: "create_project", body: { displayName: "Example" } },
        { id: "remove_claude_account", body: { id: " " } },
        { id: "set_auto_update", body: { enabled: "true" } },
        { id: "switch_deploy_version", body: { version: "invalid" } },
        { id: "wake_session", body: { target: "interval", dispatch: true, message: "Forbidden" } },
        { id: "wake_session", body: { target: "daily", message: "Update", delayMs: 1 } },
        { id: "wake_session", body: { target: "unknown", message: "Update" } },
        { id: "complete_session", body: { scope: "unknown" } },
        { id: "restore_session", body: { operationId: 42 } },
        { id: "reopen_session", body: { operationId: 42 } },
        { id: "subscribe_session_states", body: { targetSessionId: "other", states: [] } },
        { id: "subscribe_session_states", body: { targetSessionId: "other", states: ["invalid"] } },
        { id: "answer_question", body: { optionIndex: -1 } },
        { id: "remove_queued_message", body: { message: " " } },
        { id: "switch_session_auth", body: { accountId: " " } },
      ];
      for (const example of invalid)
        expect((await request(example.id, example.body)).status, example.id).toBe(400);
    } finally {
      await server.stop();
    }
  });
});
