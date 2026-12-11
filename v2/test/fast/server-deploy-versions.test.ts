import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import type * as HttpModule from "node:http";
import type * as TmuxModule from "../../src/runtime-tmux.js";
import type * as ReapModule from "../../src/sidecars/reap.js";
import type * as BuiltinsModule from "../../src/sidecars/builtins.js";
import type * as AgentProcessesModule from "../../src/agent-processes.js";
import type * as ServiceModule from "../../src/session-service.js";
import type * as ServerModule from "../../src/server.js";
import type * as AutoPingModule from "../../src/auto-ping.js";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { __resetReleasesCacheForTest } from "../../src/releases-cache.js";
import { startServer } from "../../src/server.js";
import { getVersion } from "../../src/version.js";
import { listSessions } from "../../src/metadata.js";
import { startOnFreePort } from "../helpers/common.js";

const fixtureIsolation = vi.hoisted(() => {
  type WorkMethod = "spawn" | "sendWithAttempt" | "deliverPrepared" | "runAutoUpdateTick";
  const flags = [
    "attentionMonitorRunning",
    "dashboardLoopRunning",
    "reaperRunning",
    "sessionGcRunning",
    "detachedOrphanSweepRunning",
    "telegramTopicGcRunning",
    "scheduledWakeMonitorRunning",
    "sidecarReaperRunning",
    "memoryShedRunning",
  ] as const;
  const holders = [
    "backgroundSpawnRuns",
    "backgroundLoopRuns",
    "queuedDeliveryAttempts",
    "prCheckRuns",
    "sidecarHealTasks",
    "deliveryRuns",
    "queueDeliveryInFlight",
    "todoNudgesInFlight",
    "spawnsInFlight",
    "staleParksInFlight",
    "launchesInFlight",
    "closeoutTakesInFlight",
    "triggerBirthsInFlight",
    "durableSpawnRuns",
    "keyedHandoffsInFlight",
    "handoffsInFlight",
    "reopensInFlight",
    "classificationsInFlight",
    "conversationReadChain",
    "paneWriteLocks",
    "sessionLifecycleLocks",
    "telegramTypingInFlight",
  ] as const;
  type View = Record<WorkMethod, (...args: never[]) => Promise<unknown>> &
    Record<(typeof flags)[number], boolean> &
    Record<(typeof holders)[number], { readonly size: number }> & {
      sidecarObservationRun: Promise<unknown> | undefined;
      authAccounts: { read(): { accounts: readonly unknown[] } };
      authTerminals: { sweep(accountIds: readonly string[]): Promise<void> };
    };
  interface Shadow {
    target: object;
    name: WorkMethod | "sweep";
    original: PropertyDescriptor | undefined;
    value: (...args: never[]) => Promise<unknown>;
  }
  interface RecordEntry {
    service: ServiceModule.SessionService;
    view: View;
    dataDir: string;
    shadows: Shadow[];
    forbidden: number;
    authExcluded: number;
    stop: (() => Promise<void>) | null;
    stopTask: Promise<void> | null;
    stopSettled: boolean;
    stopRejected: boolean;
    stopError: unknown;
    lifecycle: "pending" | "started" | "expected-bind-failed";
    startupEvents: string[];
    failedListener: Pick<HttpModule.Server, "listening"> | null;
    autoPing: { disposed: boolean; timer: unknown } | null;
    disposeMethod: ServiceModule.SessionService["dispose"];
    autoPingDispose: AutoPingModule.AutoPingService["dispose"] | null;
  }
  const records = new Map<ServiceModule.SessionService, RecordEntry>();
  const autoPings = new Map<object, RecordEntry>();
  const dataDirs = new Set<string>();
  const counters = { observations: 0, authExcluded: 0, builtinExcluded: 0, forbidden: 0 };
  const reject = (): Promise<never> => {
    counters.forbidden++;
    return Promise.reject(new Error("Deploy fixture forbids external control"));
  };
  const verify = (record: RecordEntry): void => {
    if (
      record.service.dispose !== record.disposeMethod ||
      Object.getOwnPropertyDescriptor(record.service, "dispose") !== undefined ||
      (record.autoPing !== null &&
        ((record.autoPing as unknown as AutoPingModule.AutoPingService).dispose !==
          record.autoPingDispose ||
          Object.getOwnPropertyDescriptor(record.autoPing, "dispose") !== undefined))
    )
      throw new Error("Deploy cleanup observer identity changed");
    for (const shadow of record.shadows) {
      const descriptor = Object.getOwnPropertyDescriptor(shadow.target, shadow.name);
      if (
        !descriptor ||
        descriptor.value !== shadow.value ||
        descriptor.writable !== false ||
        descriptor.configurable !== true ||
        descriptor.enumerable !== false
      ) {
        throw new Error("Deploy fixture guard descriptor changed");
      }
    }
    if (record.shadows.length !== 5)
      throw new Error("Deploy fixture guard installation incomplete");
  };
  const drained = (record: RecordEntry): boolean =>
    flags.every((name) => record.view[name] === false) &&
    holders.every((name) => record.view[name]?.size === 0) &&
    record.view.sidecarObservationRun === undefined;
  return {
    records,
    dataDirs,
    counters,
    reject,
    verify,
    drained,
    observe(): void {
      counters.observations++;
    },
    install(service: ServiceModule.SessionService): void {
      if (records.has(service)) throw new Error("Duplicate deploy fixture instance");
      const view = service as unknown as View;
      const record: RecordEntry = {
        service,
        view,
        dataDir: service.config.dataDir,
        shadows: [],
        forbidden: 0,
        authExcluded: 0,
        stop: null,
        stopTask: null,
        stopSettled: false,
        stopRejected: false,
        stopError: undefined,
        lifecycle: "pending",
        startupEvents: [],
        failedListener: null,
        autoPing: null,
        disposeMethod: service.dispose,
        autoPingDispose: null,
      };
      records.set(service, record);
      if (!dataDirs.has(record.dataDir)) throw new Error("Deploy fixture data root not registered");
      const install = (target: object, name: Shadow["name"], value: Shadow["value"]): void => {
        const original = Object.getOwnPropertyDescriptor(target, name);
        if (original) throw new Error("Unexpected deploy fixture own method");
        const shadow = { target, name, original, value };
        record.shadows.push(shadow);
        Object.defineProperty(target, name, {
          value,
          writable: false,
          configurable: true,
          enumerable: false,
        });
      };
      for (const name of [
        "spawn",
        "sendWithAttempt",
        "deliverPrepared",
        "runAutoUpdateTick",
      ] as const) {
        if (typeof view[name] !== "function")
          throw new Error("Missing deploy fixture work boundary");
        install(service, name, (): Promise<never> => {
          record.forbidden++;
          return reject();
        });
      }
      if (typeof view.authTerminals.sweep !== "function")
        throw new Error("Missing auth sweep boundary");
      install(view.authTerminals, "sweep", async (accountIds: readonly string[]): Promise<void> => {
        try {
          const root = realpathSync(record.dataDir);
          const terminalRoot = join(root, "auth-terminal");
          if (
            root !== record.dataDir ||
            statSync(root).uid !== process.getuid?.() ||
            accountIds.length ||
            view.authAccounts.read().accounts.length ||
            listSessions(root).length ||
            existsSync(join(root, "auth-proxy-state.json")) ||
            (existsSync(terminalRoot) &&
              (lstatSync(terminalRoot).isSymbolicLink() ||
                realpathSync(terminalRoot) !== terminalRoot ||
                readdirSync(terminalRoot).length))
          ) {
            throw new Error("Deploy auth exclusion requires empty owned fixture");
          }
        } catch (error) {
          record.forbidden++;
          counters.forbidden++;
          throw error;
        }
        record.authExcluded++;
        counters.authExcluded++;
      });
      if (
        view.authAccounts.read().accounts.length ||
        listSessions(record.dataDir).length ||
        existsSync(join(record.dataDir, "auth-proxy-state.json")) ||
        Object.values(service.config.projects).some(
          (project) => Object.keys(project.sidecars ?? {}).length !== 0,
        )
      ) {
        record.forbidden++;
        counters.forbidden++;
        throw new Error("Deploy constructor fixture is not empty");
      }
    },
    associate(server: Awaited<ReturnType<typeof ServerModule.startServer>>): void {
      const record = records.get(server);
      if (!record || record.service !== server || record.stop !== null)
        throw new Error("Deploy raw instance mismatch");
      verify(record);
      record.stop = server.stop.bind(server);
      record.lifecycle = "started";
    },
    disposeService(service: ServiceModule.SessionService, dispose: () => void): void {
      const record = records.get(service);
      if (!record) throw new Error("Unregistered deploy service disposal");
      dispose();
      if (record.lifecycle === "pending") record.startupEvents.push("service.dispose");
    },
    installAutoPing(ping: AutoPingModule.AutoPingService, dataDir: string): void {
      const matches = [...records.values()].filter((record) => record.dataDir === dataDir);
      const record = matches[0];
      if (matches.length !== 1 || !record || record.autoPing !== null || autoPings.has(ping))
        throw new Error("Ambiguous deploy AutoPing identity");
      record.autoPing = ping as unknown as NonNullable<RecordEntry["autoPing"]>;
      record.autoPingDispose = ping.dispose;
      autoPings.set(ping, record);
    },
    disposeAutoPing(ping: AutoPingModule.AutoPingService, dispose: () => void): void {
      const record = autoPings.get(ping);
      if (!record) throw new Error("Unregistered deploy AutoPing disposal");
      dispose();
      if (record.lifecycle === "pending") record.startupEvents.push("autoPing.dispose");
    },
    closedStartupListener(
      service: ServiceModule.SessionService,
      listener: Pick<HttpModule.Server, "listening">,
    ): void {
      const record = records.get(service);
      if (!record) throw new Error("Unregistered deploy listener close");
      if (record.lifecycle === "pending") {
        if (record.failedListener !== null) throw new Error("Duplicate startup close callback");
        record.failedListener = listener;
        record.startupEvents.push("http.close.callback");
      }
    },
    async expectedBindFailure(
      service: ServiceModule.SessionService,
      listener: Pick<HttpModule.Server, "listening">,
    ): Promise<void> {
      const record = records.get(service);
      if (!record) throw new Error("Missing failed startup record");
      const deadline = Date.now() + 5_000;
      while (!drained(record)) {
        if (Date.now() >= deadline) throw new Error("Failed startup background work did not drain");
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      }
      if (
        !record ||
        record.lifecycle !== "pending" ||
        record.stop !== null ||
        record.failedListener !== listener ||
        listener.listening ||
        record.startupEvents.join(",") !== "service.dispose,autoPing.dispose,http.close.callback" ||
        record.autoPing?.disposed !== true ||
        record.autoPing.timer !== null ||
        !drained(record)
      )
        throw new Error("Failed bind did not complete its real startup cleanup");
      verify(record);
      record.lifecycle = "expected-bind-failed";
    },
    excludeBuiltin(ownedPorts: ReadonlySet<number>): Promise<number> {
      if (
        !records.size ||
        ownedPorts.size ||
        [...records.values()].some(
          (record) =>
            listSessions(record.dataDir).length !== 0 ||
            record.view.authAccounts.read().accounts.length !== 0,
        )
      ) {
        return reject();
      }
      counters.builtinExcluded++;
      return Promise.resolve(0);
    },
    async teardown(): Promise<void> {
      const errors: unknown[] = [];
      for (const record of records.values()) {
        if (record.lifecycle === "expected-bind-failed") {
          if (
            record.stop !== null ||
            record.failedListener?.listening !== false ||
            record.startupEvents.join(",") !==
              "service.dispose,autoPing.dispose,http.close.callback" ||
            record.autoPing?.disposed !== true ||
            record.autoPing.timer !== null ||
            !drained(record)
          )
            errors.push(new Error("Expected failed startup remains active"));
          continue;
        }
        if (record.stop === null) {
          errors.push(new Error("Deploy startup lacks real stop"));
          continue;
        }
        if (record.stopTask === null) {
          const stop = record.stop;
          record.stopTask = Promise.resolve()
            .then(() => stop())
            .then(
              () => {
                record.stopSettled = true;
              },
              (error: unknown) => {
                record.stopError = error;
                record.stopRejected = true;
                record.stopSettled = true;
              },
            );
        }
      }
      const deadline = Date.now() + 5_000;
      while (
        [...records.values()].some(
          (record) =>
            (record.lifecycle !== "expected-bind-failed" && !record.stopSettled) ||
            !drained(record),
        )
      ) {
        if (Date.now() >= deadline) {
          errors.push(new Error("Deploy stop or complete drain unresolved"));
          break;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      }
      for (const record of records.values()) {
        if (record.stopRejected) errors.push(record.stopError);
        if (record.autoPing?.disposed !== true || record.autoPing.timer !== null)
          errors.push(new Error("Deploy AutoPing timer remains active"));
        if (
          (record.lifecycle !== "expected-bind-failed" && !record.stopSettled) ||
          !drained(record)
        )
          errors.push(new Error("Deploy fixture remains active"));
        if (record.forbidden) errors.push(new Error("Deploy fixture attempted forbidden work"));
      }
      try {
        httpCapture.verify();
      } catch (error) {
        errors.push(error);
      }
      console.info("Deploy fixture boundaries", {
        ...counters,
        instances: records.size,
        allDrained: [...records.values()].every(drained),
      });
      if (counters.forbidden) errors.push(new Error("Deploy module boundary attempted control"));
      if (errors.length)
        throw new AggregateError(errors, "Deploy fixture stop/drain failed; guards retained");
      vi.restoreAllMocks();
      for (const record of records.values()) verify(record);
      httpCapture.verify();
      for (const [service, record] of records) {
        for (const shadow of record.shadows) {
          if (shadow.original) Object.defineProperty(shadow.target, shadow.name, shadow.original);
          else if (!Reflect.deleteProperty(shadow.target, shadow.name))
            throw new Error("Deploy guard retirement failed");
        }
        records.delete(service);
      }
      autoPings.clear();
      httpCapture.retire();
    },
  };
});

vi.mock("../../src/runtime-tmux.js", async (importOriginal) => {
  const actual = await importOriginal<typeof TmuxModule>();
  const observe = fixtureIsolation.observe;
  const reject = fixtureIsolation.reject;
  return {
    ...actual,
    listTmuxSessionNames: async () => {
      observe();
      return new Set<string>();
    },
    refreshTmuxFleetSnapshot: async () => {
      observe();
    },
    tmuxSessionExists: async () => {
      observe();
      return false;
    },
    sidecarTmuxAlive: async () => {
      observe();
      return false;
    },
    getTmuxSessionPresence: async () => {
      observe();
      return { present: false, unresponsive: true };
    },
    getSidecarTmuxPresence: async () => {
      observe();
      return { present: false, unresponsive: true };
    },
    getTmuxPanePresence: async () => {
      observe();
      return { dead: true, unresponsive: true };
    },
    tmuxPaneDead: async () => {
      observe();
      return true;
    },
    getTmuxSessionActivity: async () => {
      observe();
      return null;
    },
    getTmuxPanePid: async () => {
      observe();
      return null;
    },
    lookupTmuxPanePid: async () => {
      observe();
      return { status: "unavailable" };
    },
    lookupTmuxSessionPanePids: async () => {
      observe();
      return { status: "unavailable" };
    },
    getFleetSessionRssBytes: async () => {
      observe();
      return new Map<string, number>();
    },
    probeTmuxProcessMatch: async () => {
      observe();
      return { alive: false, matchedByName: false, unresponsive: true };
    },
    isProcessRunningInTmux: async () => {
      observe();
      return false;
    },
    readTmuxServerPid: async () => {
      observe();
      return { status: "unavailable" };
    },
    captureTmuxPane: async () => {
      observe();
      return null;
    },
    captureTmuxPaneOrEmpty: async () => {
      observe();
      return "";
    },
    killTmuxSession: reject,
    killTmuxSessionTree: reject,
    createTmuxSession: reject,
    createTmuxCommandSession: reject,
    createTmuxSidecarSession: reject,
    sendSensitiveMessageToTmux: reject,
    sendInterruptKeysToTmux: reject,
    sendMessageToTmux: reject,
    sendSubmitKeyToTmux: reject,
    sendMenuSelectionKeys: reject,
    waitForTmuxReady: reject,
  } satisfies typeof actual;
});

vi.mock("../../src/sidecars/reap.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ReapModule>();
  return {
    ...actual,
    snapshotProcesses: async (): Promise<ReapModule.ProcSnapshot> => {
      fixtureIsolation.observe();
      return { ok: false, byPid: new Map(), byPgid: new Map() };
    },
    readProcessStarttime: async () => {
      fixtureIsolation.observe();
      return null;
    },
    readLiveProcessStarttime: async () => {
      fixtureIsolation.observe();
      return null;
    },
    reapRecordedIdentity: fixtureIsolation.reject,
    reapRecordedPortDaemon: fixtureIsolation.reject,
    reapSidecarPane: fixtureIsolation.reject,
    signalSidecarPane: fixtureIsolation.reject,
    confirmReaps: fixtureIsolation.reject,
    sweepSidecars: fixtureIsolation.reject,
    killTree: () => {
      fixtureIsolation.counters.forbidden++;
      throw new Error("Deploy fixture forbids signals");
    },
  } satisfies typeof actual;
});

vi.mock("../../src/sidecars/builtins.js", async (importOriginal) => {
  const actual = await importOriginal<typeof BuiltinsModule>();
  return {
    ...actual,
    BUILTIN_SIDECARS: Object.fromEntries(
      Object.entries(actual.BUILTIN_SIDECARS).map(([name, definition]) => [
        name,
        { ...definition, sweepLeaked: fixtureIsolation.excludeBuiltin },
      ]),
    ),
  } satisfies typeof actual;
});

vi.mock("../../src/agent-processes.js", async (importOriginal) => {
  const actual = await importOriginal<typeof AgentProcessesModule>();
  return {
    ...actual,
    listDetachedSessionOwners: async () => {
      fixtureIsolation.observe();
      return { status: "unavailable" };
    },
    findForeignAgentProcessesForSession: async () => {
      fixtureIsolation.observe();
      return { status: "unavailable" };
    },
    capturePaneAgentProcesses: fixtureIsolation.reject,
    captureAgentProcessesForLaunch: fixtureIsolation.reject,
    terminateAgentProcesses: fixtureIsolation.reject,
    terminateDetachedSessionProcesses: fixtureIsolation.reject,
    scanUnownedAgentProcesses: fixtureIsolation.reject,
    checkAgentProcessOwnership: fixtureIsolation.reject,
  } satisfies typeof actual;
});

vi.mock("../../src/session-service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ServiceModule>();
  return {
    ...actual,
    SessionService: class extends actual.SessionService {
      constructor(...args: ConstructorParameters<typeof actual.SessionService>) {
        super(...args);
        fixtureIsolation.install(this);
        const capture = httpCapture.active;
        if (!capture || capture.service !== null) throw new Error("Missing unique startup window");
        capture.service = this;
      }

      override dispose(): void {
        fixtureIsolation.disposeService(this, () => super.dispose());
      }
    },
  } satisfies typeof actual;
});

vi.mock("../../src/auto-ping.js", async (importOriginal) => {
  const actual = await importOriginal<typeof AutoPingModule>();
  return {
    ...actual,
    AutoPingService: class extends actual.AutoPingService {
      constructor(...args: ConstructorParameters<typeof actual.AutoPingService>) {
        super(...args);
        fixtureIsolation.installAutoPing(this, args[0]);
      }

      override dispose(): void {
        fixtureIsolation.disposeAutoPing(this, () => super.dispose());
      }
    },
  } satisfies typeof actual;
});

const httpCapture = vi.hoisted(() => {
  type Listener = Pick<HttpModule.Server, "address" | "listening">;
  interface Bind {
    server: Listener;
    original: PropertyDescriptor | undefined;
    value: unknown;
    configuredPort: number;
    delegatedPort: number;
    occupied: { squatter: Server; port: number } | null;
    occupiedLiveAtListen: boolean;
    error: unknown;
    originalClose: PropertyDescriptor | undefined;
    closeValue: unknown;
    closeCalls: number;
    closeCallbacks: number;
    host: "127.0.0.1";
    listenCalls: number;
    forbidden: number;
  }
  const records = new Set<Bind>();
  return {
    configPort: 1 as const,
    active: null as {
      servers: Listener[];
      binds: Bind[];
      service: ServiceModule.SessionService | null;
      occupied: { squatter: Server; port: number } | null;
    } | null,
    failed: [] as Listener[][],
    records,
    forbidden: 0,
    verify(): void {
      if (this.forbidden) throw new Error("HTTP fixture attempted unexpected listen");
      for (const record of records) {
        const descriptor = Object.getOwnPropertyDescriptor(record.server, "listen");
        const closeDescriptor = Object.getOwnPropertyDescriptor(record.server, "close");
        if (
          record.listenCalls !== 1 ||
          record.forbidden ||
          (record.occupied === null
            ? record.configuredPort !== 1 || record.delegatedPort !== 0
            : record.configuredPort !== record.occupied.port ||
              record.delegatedPort !== record.occupied.port ||
              !record.occupiedLiveAtListen ||
              record.closeCalls !== 1 ||
              record.closeCallbacks !== 1 ||
              record.server.listening ||
              typeof record.error !== "object" ||
              record.error === null ||
              !("code" in record.error) ||
              record.error.code !== "EADDRINUSE") ||
          record.host !== "127.0.0.1" ||
          !descriptor ||
          descriptor.value !== record.value ||
          descriptor.writable !== false ||
          descriptor.configurable !== true ||
          descriptor.enumerable !== false ||
          !closeDescriptor ||
          closeDescriptor.value !== record.closeValue ||
          closeDescriptor.writable !== false ||
          closeDescriptor.configurable !== true ||
          closeDescriptor.enumerable !== false
        ) {
          throw new Error("HTTP fixture bind guard changed");
        }
      }
    },
    retire(): void {
      for (const record of records) {
        if (record.original) Object.defineProperty(record.server, "listen", record.original);
        else if (!Reflect.deleteProperty(record.server, "listen"))
          throw new Error("HTTP listen retirement failed");
        if (record.originalClose)
          Object.defineProperty(record.server, "close", record.originalClose);
        else if (!Reflect.deleteProperty(record.server, "close"))
          throw new Error("HTTP close retirement failed");
        records.delete(record);
      }
    },
  };
});

vi.mock("node:http", async (importOriginal) => {
  const actual = await importOriginal<typeof HttpModule>();
  function createServer<
    Request extends typeof HttpModule.IncomingMessage = typeof HttpModule.IncomingMessage,
    Response extends typeof HttpModule.ServerResponse<InstanceType<Request>> =
      typeof HttpModule.ServerResponse,
  >(
    this: unknown,
    requestListener?: HttpModule.RequestListener<Request, Response>,
  ): HttpModule.Server<Request, Response>;
  function createServer<
    Request extends typeof HttpModule.IncomingMessage = typeof HttpModule.IncomingMessage,
    Response extends typeof HttpModule.ServerResponse<InstanceType<Request>> =
      typeof HttpModule.ServerResponse,
  >(
    this: unknown,
    options: HttpModule.ServerOptions<Request, Response>,
    requestListener?: HttpModule.RequestListener<Request, Response>,
  ): HttpModule.Server<Request, Response>;
  function createServer<
    Request extends typeof HttpModule.IncomingMessage = typeof HttpModule.IncomingMessage,
    Response extends typeof HttpModule.ServerResponse<InstanceType<Request>> =
      typeof HttpModule.ServerResponse,
  >(
    this: unknown,
    ...args:
      | [requestListener?: HttpModule.RequestListener<Request, Response>]
      | [
          options: HttpModule.ServerOptions<Request, Response>,
          requestListener?: HttpModule.RequestListener<Request, Response>,
        ]
  ): HttpModule.Server<Request, Response> {
    const forward = actual.createServer.bind(this);
    let server: HttpModule.Server<Request, Response>;
    if (args.length === 0) {
      server = forward<Request, Response>();
    } else if (args.length === 1) {
      const first = args[0];
      server =
        typeof first === "function" || first === undefined
          ? forward<Request, Response>(first)
          : forward<Request, Response>(first);
    } else {
      server = forward<Request, Response>(args[0], args[1]);
    }
    const capture = httpCapture.active;
    if (capture) {
      capture.servers.push(server);
      const originalListen = server.listen.bind(server);
      const originalClose = server.close.bind(server);
      const bind = {
        server,
        original: Object.getOwnPropertyDescriptor(server, "listen"),
        value: undefined as unknown,
        configuredPort: capture.occupied?.port ?? httpCapture.configPort,
        delegatedPort: capture.occupied?.port ?? 0,
        occupied: capture.occupied,
        occupiedLiveAtListen: false,
        error: undefined as unknown,
        originalClose: Object.getOwnPropertyDescriptor(server, "close"),
        closeValue: undefined as unknown,
        closeCalls: 0,
        closeCallbacks: 0,
        host: "127.0.0.1" as const,
        listenCalls: 0,
        forbidden: 0,
      };
      const isCallback = (value: unknown): value is () => void => typeof value === "function";
      function listen(
        this: HttpModule.Server<Request, Response>,
        ...listenArgs: readonly unknown[]
      ): HttpModule.Server<Request, Response> {
        if (
          this !== server ||
          httpCapture.active !== capture ||
          !capture.servers.includes(server) ||
          !capture.binds.includes(bind) ||
          listenArgs.length !== 3 ||
          listenArgs[0] !== bind.configuredPort ||
          listenArgs[1] !== bind.host ||
          !isCallback(listenArgs[2]) ||
          bind.listenCalls !== 0
        ) {
          bind.forbidden++;
          httpCapture.forbidden++;
          throw new Error("HTTP fixture rejects unexpected listen");
        }
        if (bind.occupied !== null) {
          const address = bind.occupied.squatter.address();
          if (
            !bind.occupied.squatter.listening ||
            !address ||
            typeof address === "string" ||
            address.address !== bind.host ||
            address.port !== bind.occupied.port ||
            bind.occupied.port <= 1
          ) {
            bind.forbidden++;
            throw new Error("Occupied bind lacks the exact live owned squatter");
          }
          bind.occupiedLiveAtListen = true;
          server.once("error", (error) => {
            bind.error = error;
          });
        }
        bind.listenCalls++;
        const listening = originalListen(
          { port: bind.delegatedPort, host: bind.host },
          listenArgs[2],
        );
        if (listening !== server) {
          bind.forbidden++;
          httpCapture.forbidden++;
          throw new Error("HTTP fixture listen changed server identity");
        }
        return listening;
      }
      bind.value = listen;
      const close: typeof server.close = function (
        this: HttpModule.Server<Request, Response>,
        callback,
      ) {
        if (this !== server) throw new Error("HTTP fixture close changed receiver");
        bind.closeCalls++;
        return originalClose((error) => {
          bind.closeCallbacks++;
          if (!capture.service) throw new Error("Closing listener lacks its raw service");
          fixtureIsolation.closedStartupListener(capture.service, server);
          callback?.(error);
        });
      };
      bind.closeValue = close;
      httpCapture.records.add(bind);
      capture.binds.push(bind);
      Object.defineProperty(server, "listen", {
        value: listen,
        writable: false,
        configurable: true,
        enumerable: false,
      });
      Object.defineProperty(server, "close", {
        value: close,
        writable: false,
        configurable: true,
        enumerable: false,
      });
    }
    return server;
  }
  return { ...actual, createServer } satisfies typeof actual;
});

async function startFixture(
  configPath: string,
  occupied: { squatter: Server; port: number } | null = null,
) {
  if (httpCapture.active !== null) throw new Error("Nested HTTP fixture capture");
  const window: NonNullable<typeof httpCapture.active> = {
    servers: [],
    binds: [],
    service: null,
    occupied,
  };
  httpCapture.active = window;
  let started: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    started = await startServer(configPath, { info: () => undefined, warn: () => undefined });
    fixtureIsolation.associate(started);
    if (window.servers.length !== 1 || window.binds.length !== 1)
      throw new Error("Expected one real HTTP fixture server");
    const listener = window.servers[0];
    if (window.binds[0]?.server !== listener || window.binds[0]?.listenCalls !== 1) {
      throw new Error("HTTP fixture did not delegate one owned bind");
    }
    httpCapture.verify();
    const address = listener?.address();
    if (
      !listener?.listening ||
      !address ||
      typeof address === "string" ||
      address.address !== "127.0.0.1" ||
      address.port <= 0
    ) {
      throw new Error("HTTP fixture has no retained IP listener");
    }
    return { server: started, port: address.port, listener };
  } catch (error) {
    httpCapture.failed.push(window.servers);
    if (occupied !== null && !started) {
      const bind = window.binds[0];
      const listener = window.servers[0];
      if (
        !window.service ||
        window.servers.length !== 1 ||
        window.binds.length !== 1 ||
        !bind ||
        !listener ||
        bind.server !== listener ||
        bind.occupied !== occupied ||
        bind.error !== error ||
        typeof error !== "object" ||
        error === null ||
        !("code" in error) ||
        error.code !== "EADDRINUSE"
      ) {
        throw new AggregateError([error], "Unexpected failed occupied-bind fixture", {
          cause: error,
        });
      }
      await fixtureIsolation.expectedBindFailure(window.service, listener);
      httpCapture.verify();
    }
    if (started) {
      try {
        await started.stop();
      } catch (stopError) {
        throw new AggregateError([error, stopError], "HTTP fixture validation and stop failed", {
          cause: stopError,
        });
      }
    }
    throw error;
  } finally {
    httpCapture.active = null;
  }
}

interface DeployVersionsResponse {
  current: string;
  available: Array<{ tag: string; publishedAt: string }>;
  autoUpdate: boolean;
  stale?: boolean;
  registryError?: string;
  updateFailure?: { version: string; failureKind: string; initiator: string };
}

function isDeployVersionsResponse(value: unknown): value is DeployVersionsResponse {
  if (typeof value !== "object" || value === null) return false;
  const v = value as { current?: unknown; available?: unknown; autoUpdate?: unknown };
  return (
    typeof v.current === "string" && Array.isArray(v.available) && typeof v.autoUpdate === "boolean"
  );
}

// Boots a daemon on a fresh port, retrying through startOnFreePort when the
// picked port is taken before listen. beforeStart seeds dataDir per attempt.
// configPort and onStartError exist for the stolen-port regression only.
async function startInstance(
  options: {
    autoUpdate?: boolean;
    beforeStart?: (port: number, dataDir: string) => Promise<void>;
    configPort?: (pickedPort: number) => number;
    onStartError?: (error: unknown) => void;
    occupiedFirst?: { squatter: Server; port: number };
  } = {},
): Promise<Awaited<ReturnType<typeof startFixture>> & { dataDir: string; probePort: number }> {
  let dataDir = "";
  let attempts = 0;
  const result = await startOnFreePort(
    async (_port, configPath) => {
      const occupied = attempts++ === 0 ? (options.occupiedFirst ?? null) : null;
      try {
        return await startFixture(configPath, occupied);
      } catch (error) {
        options.onStartError?.(error);
        if (occupied === null)
          throw new AggregateError([error], "Unexpected deploy startup failure", { cause: error });
        throw error;
      }
    },
    async (pickedPort) => {
      const port = options.configPort?.(pickedPort) ?? httpCapture.configPort;
      const instance = await setupInstance(port, options.autoUpdate);
      dataDir = instance.dataDir;
      await options.beforeStart?.(port, dataDir);
      return instance.configPath;
    },
  );
  return { ...result.server, dataDir, probePort: result.port };
}

async function setupInstance(
  port: number,
  autoUpdate?: boolean,
): Promise<{ configPath: string; dataDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "spur-deploy-versions-"));
  const repoDir = join(root, "repo");
  const dataDir = join(root, "data");
  const worktreeDir = join(root, "worktrees");
  await mkdir(repoDir, { recursive: true });
  const configPath = join(root, "spur.yaml");
  await writeFile(
    configPath,
    [
      "server:",
      "  host: 127.0.0.1",
      `  port: ${port}`,
      `dataDir: ${dataDir}`,
      `worktreeDir: ${worktreeDir}`,
      ...(autoUpdate === undefined ? [] : [`autoUpdate: ${autoUpdate}`]),
      "projects:",
      "  demo:",
      `    path: ${repoDir}`,
    ].join("\n"),
    "utf8",
  );
  fixtureIsolation.dataDirs.add(dataDir);
  return { configPath, dataDir };
}

describe("GET /deploy/versions", () => {
  let fetchSpy: Mock<typeof fetch>;
  let originalFetch: typeof fetch;

  beforeEach(() => {
    __resetReleasesCacheForTest();
    originalFetch = globalThis.fetch;
    fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    if (httpCapture.active !== null) throw new Error("HTTP fixture capture was not released");
    await fixtureIsolation.teardown();
  });

  it("returns current version and sorted available releases", async () => {
    const registryDoc = {
      versions: { "0.1.0": {}, "0.2.0": {}, "1.0.0-beta.1": {} },
      time: {
        "0.1.0": "2026-01-01T00:00:00.000Z",
        "0.2.0": "2026-02-01T00:00:00.000Z",
        "1.0.0-beta.1": "2026-03-01T00:00:00.000Z",
      },
    };
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify(registryDoc), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const { server, port } = await startInstance();

    try {
      // Use the real network fetch to talk to the local daemon by temporarily
      // restoring it. The daemon's own /deploy/versions call already happened
      // in-process and was mocked above.
      const realFetch = originalFetch.bind(globalThis);
      const response = await realFetch(`http://127.0.0.1:${port}/deploy/versions`);
      expect(response.status).toBe(200);
      const body: unknown = await response.json();
      expect(isDeployVersionsResponse(body)).toBe(true);
      if (!isDeployVersionsResponse(body)) throw new Error("unreachable");
      expect(typeof body.current).toBe("string");
      expect(body.available.map((entry) => entry.tag)).toEqual(["0.2.0", "0.1.0"]);
      expect(body.autoUpdate).toBe(false);
    } finally {
      await server.stop();
    }
  });

  it("carries autoUpdate: true when the config sets the key", async () => {
    const registryDoc = {
      versions: { "0.1.0": {} },
      time: { "0.1.0": "2026-01-01T00:00:00.000Z" },
    };
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify(registryDoc), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const { server, port } = await startInstance({ autoUpdate: true });

    try {
      const realFetch = originalFetch.bind(globalThis);
      const response = await realFetch(`http://127.0.0.1:${port}/deploy/versions`);
      expect(response.status).toBe(200);
      const body: unknown = await response.json();
      expect(isDeployVersionsResponse(body)).toBe(true);
      if (!isDeployVersionsResponse(body)) throw new Error("unreachable");
      expect(body.autoUpdate).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it("returns 200 with empty available and registryError on registry failure", async () => {
    fetchSpy.mockRejectedValueOnce(new Error("network down"));

    const { server, port } = await startInstance();

    try {
      const realFetch = originalFetch.bind(globalThis);
      const response = await realFetch(`http://127.0.0.1:${port}/deploy/versions`);
      expect(response.status).toBe(200);
      const body: unknown = await response.json();
      expect(isDeployVersionsResponse(body)).toBe(true);
      if (!isDeployVersionsResponse(body)) throw new Error("unreachable");
      expect(body.available).toEqual([]);
      expect(body.registryError).toBe("network down");
    } finally {
      await server.stop();
    }
  });

  it("retains two port-zero listeners with independent deployment settings", async () => {
    fetchSpy.mockImplementation(
      async () =>
        new Response(JSON.stringify({ versions: {}, time: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const first = await startInstance({ autoUpdate: false });
    const failures: unknown[] = [];
    try {
      const second = await startInstance({ autoUpdate: true });
      try {
        expect(first.listener.listening).toBe(true);
        expect(second.listener.listening).toBe(true);
        expect(first.port).toBeGreaterThan(0);
        expect(second.port).toBeGreaterThan(0);
        expect(first.port).not.toBe(second.port);
        const firstResponse = await originalFetch(`http://127.0.0.1:${first.port}/deploy/versions`);
        const secondResponse = await originalFetch(
          `http://127.0.0.1:${second.port}/deploy/versions`,
        );
        expect(firstResponse.status).toBe(200);
        expect(secondResponse.status).toBe(200);
        const firstBody: unknown = await firstResponse.json();
        const secondBody: unknown = await secondResponse.json();
        expect(isDeployVersionsResponse(firstBody)).toBe(true);
        expect(isDeployVersionsResponse(secondBody)).toBe(true);
        if (!isDeployVersionsResponse(firstBody) || !isDeployVersionsResponse(secondBody)) {
          throw new Error("unexpected versions payload");
        }
        expect(firstBody.autoUpdate).toBe(false);
        expect(secondBody.autoUpdate).toBe(true);
      } catch (error) {
        failures.push(error);
      } finally {
        try {
          await second.server.stop();
        } catch (error) {
          failures.push(error);
        }
      }
    } catch (error) {
      failures.push(error);
    } finally {
      try {
        await first.server.stop();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, "HTTP listener case or stop failed");
  });

  it("boots on a fresh port when the picked port is taken before listen", async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ versions: {}, time: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    // An owned listener holds an OS-assigned port for the whole test, and the
    // first attempt's config binds it: the CI case of a port taken before listen.
    const squatter: Server = createServer();
    await new Promise<void>((resolve, reject) => {
      squatter.once("error", reject);
      squatter.listen(0, "127.0.0.1", () => {
        squatter.off("error", reject);
        resolve();
      });
    });
    const address = squatter.address();
    if (!address || typeof address === "string") throw new Error("squatter has no port");
    const squattedPort = address.port;
    const configPorts: number[] = [];
    const startErrors: unknown[] = [];
    try {
      const { server, port, listener, probePort } = await startInstance({
        occupiedFirst: { squatter, port: squattedPort },
        configPort: (_pickedPort) => {
          const configPort = configPorts.length === 0 ? squattedPort : httpCapture.configPort;
          configPorts.push(configPort);
          return configPort;
        },
        onStartError: (error) => startErrors.push(error),
      });
      try {
        expect(configPorts[0]).toBe(squattedPort);
        expect(startErrors[0]).toMatchObject({ code: "EADDRINUSE" });
        expect(configPorts.length).toBe(startErrors.length + 1);
        expect(configPorts.at(-1)).toBe(httpCapture.configPort);
        expect(listener.listening).toBe(true);
        const boundAddress = listener.address();
        if (!boundAddress || typeof boundAddress === "string")
          throw new Error("retry listener has no bound IP address");
        expect(boundAddress.address).toBe("127.0.0.1");
        expect(port).toBe(boundAddress.port);
        expect(
          [...httpCapture.records].some(
            (record) =>
              record.server === listener &&
              record.occupied === null &&
              record.configuredPort === 1 &&
              record.delegatedPort === 0 &&
              record.listenCalls === 1,
          ),
        ).toBe(true);
        expect(probePort).toBeGreaterThan(0);
        expect(port).not.toBe(squattedPort);
        const realFetch = originalFetch.bind(globalThis);
        const response = await realFetch(`http://127.0.0.1:${port}/deploy/versions`);
        expect(response.status).toBe(200);
        const body: unknown = await response.json();
        expect(isDeployVersionsResponse(body)).toBe(true);
      } finally {
        await server.stop();
      }
    } finally {
      if (squatter.listening) {
        await new Promise<void>((resolve) => squatter.close(() => resolve()));
      }
    }
  });

  describe("updateFailure", () => {
    // Terminal records differ only in the two fields the notice is derived
    // from, so one seeded record per row is the whole input.
    const TERMINAL = {
      version: "0.67.2",
      pid: 4242,
      startedAt: "2026-08-24T15:17:00Z",
      finishedAt: "2026-08-24T15:17:02Z",
      exitCode: 1,
      initiator: "auto",
    } as const;

    async function readVersions(record: unknown): Promise<DeployVersionsResponse> {
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ versions: {}, time: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      const { server, port } = await startInstance({
        beforeStart: async (_port, dataDir) => {
          await mkdir(dataDir, { recursive: true });
          if (record !== null) {
            await writeFile(
              join(dataDir, "deploy-switch.json"),
              `${JSON.stringify(record)}\n`,
              "utf8",
            );
          }
        },
      });
      try {
        const realFetch = originalFetch.bind(globalThis);
        const response = await realFetch(`http://127.0.0.1:${port}/deploy/versions`);
        expect(response.status).toBe(200);
        const body: unknown = await response.json();
        if (!isDeployVersionsResponse(body)) throw new Error("unexpected versions payload");
        return body;
      } finally {
        await server.stop();
      }
    }

    it("names the version and kind for a rolled-back record", async () => {
      const body = await readVersions({ ...TERMINAL, phase: "failed", failureKind: "rolled_back" });

      expect(body.updateFailure).toEqual({
        version: "0.67.2",
        failureKind: "rolled_back",
        initiator: "auto",
      });
    });

    it("names the version and kind for an unhealthy install that was not rolled back", async () => {
      const body = await readVersions({
        ...TERMINAL,
        phase: "failed",
        failureKind: "install_unhealthy",
      });

      expect(body.updateFailure).toEqual({
        version: "0.67.2",
        failureKind: "install_unhealthy",
        initiator: "auto",
      });
    });

    it("carries the initiator, so the UI can tell a disarm from a manual rollback", async () => {
      const body = await readVersions({
        ...TERMINAL,
        initiator: "manual",
        phase: "failed",
        failureKind: "rolled_back",
      });

      expect(body.updateFailure).toEqual({
        version: "0.67.2",
        failureKind: "rolled_back",
        initiator: "manual",
      });
    });

    it("stays absent for a failure the tick will retry, a success, and no record at all", async () => {
      const retryable = await readVersions({
        ...TERMINAL,
        phase: "failed",
        failureKind: "install_failed",
      });
      const noKind = await readVersions({ ...TERMINAL, phase: "failed" });
      const succeeded = await readVersions({ ...TERMINAL, phase: "succeeded", exitCode: 0 });
      const absent = await readVersions(null);

      expect(retryable.updateFailure).toBeUndefined();
      expect(noKind.updateFailure).toBeUndefined();
      expect(succeeded.updateFailure).toBeUndefined();
      expect(absent.updateFailure).toBeUndefined();
    });

    it("names the version and kind for an interrupted, unattributed run", async () => {
      const body = await readVersions({
        ...TERMINAL,
        phase: "failed",
        failureKind: "interrupted_unknown",
      });

      expect(body.updateFailure).toEqual({
        version: "0.67.2",
        failureKind: "interrupted_unknown",
        initiator: "auto",
      });
    });

    it("raises restart_skipped for a succeeded install newer than the running version", async () => {
      const body = await readVersions({
        ...TERMINAL,
        phase: "succeeded",
        exitCode: 0,
        outcome: "restart_skipped",
      });

      expect(body.updateFailure).toEqual({
        version: "0.67.2",
        failureKind: "restart_skipped",
        initiator: "auto",
      });
    });

    it("stays absent for restart_skipped once the running version matches", async () => {
      const body = await readVersions({
        ...TERMINAL,
        version: getVersion(),
        phase: "succeeded",
        exitCode: 0,
        outcome: "restart_skipped",
      });

      expect(body.updateFailure).toBeUndefined();
    });

    it("stays absent while a switch is running, and the GET writes nothing", async () => {
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ versions: {}, time: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      // A dead process identity: `reconcileDeploySwitchState` would rewrite
      // this to `failed` on read, so an unchanged file proves the route reads
      // and never reconciles.
      const running = {
        phase: "running",
        version: "0.67.2",
        pid: 4242,
        processStartTime: "1",
        startedAt: "2026-08-24T15:17:00Z",
        initiator: "auto",
      };
      const onDisk = `${JSON.stringify(running)}\n`;
      const { server, port, dataDir } = await startInstance({
        beforeStart: async (_port, dir) => {
          await mkdir(dir, { recursive: true });
          await writeFile(join(dir, "deploy-switch.json"), onDisk, "utf8");
        },
      });
      const statePath = join(dataDir, "deploy-switch.json");
      try {
        const realFetch = originalFetch.bind(globalThis);
        const response = await realFetch(`http://127.0.0.1:${port}/deploy/versions`);
        const body: unknown = await response.json();
        if (!isDeployVersionsResponse(body)) throw new Error("unexpected versions payload");
        expect(body.updateFailure).toBeUndefined();
        expect(await readFile(statePath, "utf8")).toBe(onDisk);
      } finally {
        await server.stop();
      }
    });
  });
});
