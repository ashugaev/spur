import type * as ChildProcess from "node:child_process";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  baseConfig,
  disposeSessionServiceHarness,
  getTmuxSessionPresenceMock,
  killTmuxSessionMock,
  createTmuxSessionMock,
  listSessionsMock,
  loadConfigMock,
  loadSessionServiceModule,
  readSessionMock,
  resetSessionServiceHarness,
  runningSession,
  sessionMetadataModule,
  sessionServiceInternals,
  sidecarTmuxAliveMock,
  sendMessageToTmuxMock,
  probeWorkspaceMock,
  TEST_DATA_DIR,
  writeSessionMock,
} from "../helpers/session-service-harness.js";
import type * as RuntimeTmux from "../../src/runtime-tmux.js";
import type { SessionService } from "../../src/session-service.js";
import { SessionTransitions } from "../../src/session-transitions.js";
import { parseSessionSummaryQuery } from "../../src/session-summary.js";
import type { SessionRecord } from "../../src/types.js";

const execFileAsync = vi.hoisted(() =>
  vi.fn<(file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>>(),
);
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof ChildProcess>()),
  execFile: Object.assign(vi.fn(), { [promisify.custom]: execFileAsync }),
}));

const diagnostic = "tmux list-windows failed: The operation was aborted";
const pending = { messages: ["pending work"], awaitingPrompt: true };
let mode: "deadline_abort" | "abort" | "absent";
let service: SessionService;
let metadata: ReturnType<typeof sessionMetadataModule>;
let runtime: typeof RuntimeTmux;

async function newService() {
  const { SessionService } = await loadSessionServiceModule();
  service = new SessionService("/tmp/spur.yaml", undefined, { deferBackgroundLoops: true });
}

async function collect(id: string) {
  const detail = await service.get(id);
  const full = (await service.list({ view: "full" })).find((row) => row.id === id);
  await sessionServiceInternals(service).runDashboardCacheTick();
  const dashboard = (await service.list({ view: "dashboard" })).find((row) => row.id === id);
  return [detail, full, dashboard];
}

async function summary(id: string, state: "stopped" | "error") {
  const query = parseSessionSummaryQuery(new URLSearchParams({ scope: "all", state }));
  const { sessions } = await service.listSummary(query, [], new AbortController().signal);
  return sessions.find((row) => row.id === id);
}

beforeEach(async () => {
  await resetSessionServiceHarness(() => []);
  metadata = sessionMetadataModule();
  readSessionMock.mockImplementation(metadata.readSession);
  writeSessionMock.mockImplementation(metadata.writeSession);
  listSessionsMock.mockImplementation(metadata.listSessions);
  runtime = await vi.importActual<typeof RuntimeTmux>("../../src/runtime-tmux.js");
  getTmuxSessionPresenceMock.mockImplementation(runtime.getTmuxSessionPresence);
  const { TmuxProbeUnknownError } = await import("../../src/runtime-tmux.js");
  sidecarTmuxAliveMock.mockImplementation(async (id: string, name: string) => {
    try {
      return await runtime.sidecarTmuxAlive(id, name);
    } catch (error) {
      if (!(error instanceof runtime.TmuxProbeUnknownError)) throw error;
      // The harness resets modules while retaining its mocked runtime export.
      throw Object.assign(new TmuxProbeUnknownError(error.message), error);
    }
  });
  mode = "deadline_abort";
  execFileAsync.mockReset().mockImplementation(async (file, args) => {
    if (file !== "tmux" || !args.includes("list-windows"))
      throw new Error(`Unexpected child command: ${file} ${args.join(" ")}`);
    if (mode !== "absent")
      throw Object.assign(new Error("The operation was aborted"), {
        name: "AbortError",
        code: "ABORT_ERR",
        ...(mode === "deadline_abort"
          ? {
              cause: Object.assign(new Error("The operation was aborted due to timeout"), {
                name: "TimeoutError",
              }),
            }
          : {}),
      });
    return { stdout: "", stderr: "" };
  });
  await runtime.refreshTmuxFleetSnapshot();
  await newService();
});
afterEach(async () => {
  service.dispose();
  await disposeSessionServiceHarness();
});

describe("shared resource hold", () => {
  it("holds shared ports and process identity until the runtime observation becomes readable", async () => {
    const config = baseConfig();
    loadConfigMock.mockReturnValue({
      ...config,
      projects: {
        api: { ...config.projects.api, sidecars: { dev: { command: "must never run" } } },
      },
    });
    service.dispose();
    await newService();
    const anchor = runningSession({
      id: "abort-desk-anchor",
      status: "stopped",
      stopReason: "runtime_lost",
      worktreePath: TEST_DATA_DIR,
      sidecarNames: ["dev"],
      sidecarPorts: { dev: { http: 12345 } },
      sidecarProcs: { dev: { pid: 2_000_000_000, pgid: 2_000_000_000, starttime: 1 } },
    });
    const sibling = runningSession({
      id: "abort-desk-member",
      status: "stopped",
      stopReason: "runtime_lost",
      worktreePath: anchor.worktreePath,
      workspaceId: anchor.id,
      queuedMessages: pending,
    });
    metadata.writeSession(TEST_DATA_DIR, anchor);
    metadata.writeSession(TEST_DATA_DIR, sibling);
    const internals = sessionServiceInternals(service);
    const resource = service as unknown as {
      memberRetainsResources(member: SessionRecord): Promise<boolean>;
      sessionWithReleasedSidecarPorts(session: SessionRecord): SessionRecord;
      teardownSessionSidecars(session: SessionRecord): Promise<void>;
    };
    expect(await internals.readRuntimeSnapshot(sibling)).toMatchObject({
      runtimeAlive: false,
      probeUnresponsive: true,
    });
    const nativeSignal = vi.spyOn(process, "kill").mockImplementation(() => {
      throw new Error("Native signals forbidden in this fixture");
    });
    try {
      expect(await resource.memberRetainsResources(sibling)).toBe(true);
      expect(resource.sessionWithReleasedSidecarPorts(anchor).sidecarPorts).toEqual(
        anchor.sidecarPorts,
      );
      await resource.teardownSessionSidecars(anchor);
      expect(metadata.readSession(TEST_DATA_DIR, anchor.id)?.sidecarProcs).toEqual(
        anchor.sidecarProcs,
      );
      expect(killTmuxSessionMock).not.toHaveBeenCalled();
      expect((await service.get(anchor.id)).deskGroupMembers).toContainEqual(
        expect.objectContaining({ id: sibling.id, state: "stopped", runtimeAlive: false }),
      );
      expect(await service.get(sibling.id)).toMatchObject({ state: "stopped" });

      mode = "absent";
      await runtime.refreshTmuxFleetSnapshot();
      expect((await service.get(sibling.id)).error).toBeUndefined();
      const current = metadata.readSession(TEST_DATA_DIR, sibling.id);
      expect(current?.error).toBeUndefined();
      expect(current?.errorSource).toBeUndefined();
      expect(await resource.memberRetainsResources(current ?? sibling)).toBe(false);
      expect(resource.sessionWithReleasedSidecarPorts(anchor).sidecarPorts).toBeUndefined();
      await resource.teardownSessionSidecars(anchor);
      expect(metadata.readSession(TEST_DATA_DIR, anchor.id)?.sidecarProcs).toBeUndefined();
      expect(killTmuxSessionMock).toHaveBeenCalledExactlyOnceWith(`${anchor.id}--dev`);
      expect(nativeSignal).not.toHaveBeenCalled();
      expect(metadata.readSession(TEST_DATA_DIR, sibling.id)?.queuedMessages).toEqual(pending);
      metadata.writeSession(TEST_DATA_DIR, {
        ...(current ?? sibling),
        error: "Provider request failed",
        errorSource: "other",
      });
      expect((await service.get(anchor.id)).deskGroupMembers).toContainEqual(
        expect.objectContaining({ id: sibling.id, state: "error", runtimeAlive: false }),
      );
    } finally {
      nativeSignal.mockRestore();
    }
  });
});

describe("tmux observation incident regression", () => {
  it.each([true, false])(
    "preserves positive-runtime recovery with sidecar present=%s",
    async (sidecarPresent) => {
      const id = "abort-live-primary-and-sidecar";
      const name = `${id}--dev`;
      metadata.writeSession(
        TEST_DATA_DIR,
        runningSession({
          id,
          status: "stopped",
          stopReason: "runtime_lost",
          agentSessionId: "fixture-native-session",
          sidecarNames: ["dev"],
          error: `Session status detection failed: Resource readout ${name}: ${diagnostic}`,
          errorSource: "other",
          queuedMessages: pending,
        }),
      );
      const sessions = sidecarPresent ? [id, name] : [id];
      execFileAsync.mockResolvedValue({
        stdout: sessions.map((session) => `${session} 1700000000`).join("\n"),
        stderr: "",
      });
      await runtime.refreshTmuxFleetSnapshot();
      expect((await service.get(id)).sidecars).toContainEqual(
        expect.objectContaining({ name: "dev", alive: sidecarPresent }),
      );
      await service.get(id);
      const recovered = metadata.readSession(TEST_DATA_DIR, id);
      expect(recovered).toMatchObject({ status: "running", queuedMessages: pending });
      expect(recovered?.error).toBeUndefined();
      expect(recovered?.errorSource).toBeUndefined();
      expect(createTmuxSessionMock).not.toHaveBeenCalled();
      expect(killTmuxSessionMock).not.toHaveBeenCalled();
    },
  );

  it.each(["replacement launch", "newly present primary"] as const)(
    "fences classifier cleanup across the named-resource sample with a %s",
    async (race) => {
      const id = "abort-classifier-race";
      const name = `${id}--dev`;
      const record = runningSession({
        id,
        status: "stopped",
        stopReason: "runtime_lost",
        agentLaunchId: "original-launch",
        error: `Session status detection failed: Resource readout ${name}: ${diagnostic}`,
        errorSource: "other",
        queuedMessages: pending,
      });
      const expected =
        race === "replacement launch" ? { ...record, agentLaunchId: "replacement-launch" } : record;
      metadata.writeSession(TEST_DATA_DIR, record);
      mode = "absent";
      await runtime.refreshTmuxFleetSnapshot();
      getTmuxSessionPresenceMock.mockImplementation(async (target, options) => {
        if (target === name) {
          if (race === "replacement launch") {
            metadata.writeSession(TEST_DATA_DIR, expected);
          } else {
            execFileAsync.mockResolvedValue({ stdout: `${id} 1700000000`, stderr: "" });
            await runtime.refreshTmuxFleetSnapshot();
          }
        }
        return runtime.getTmuxSessionPresence(target, options);
      });
      writeSessionMock.mockClear();
      await sessionServiceInternals(service).classifySessionRecord(record);
      expect(getTmuxSessionPresenceMock).toHaveBeenCalledWith(name, { alongside: id });
      expect(metadata.readSession(TEST_DATA_DIR, id)).toMatchObject(expected);
      expect(writeSessionMock).not.toHaveBeenCalled();
    },
  );

  it("keeps a wrapped diagnostic canonical while only the named sidecar is present", async () => {
    const id = "abort-sidecar-still-present";
    const name = `${id}--dev`;
    const record = runningSession({
      id,
      status: "stopped",
      stopReason: "runtime_lost",
      agentSessionId: "fixture-native-session",
      sidecarNames: ["dev"],
      error: `Session status detection failed: Resource readout ${name}: ${diagnostic}`,
      errorSource: "other",
      queuedMessages: pending,
    });
    metadata.writeSession(TEST_DATA_DIR, record);
    const before = metadata.readSession(TEST_DATA_DIR, id);
    execFileAsync.mockResolvedValue({ stdout: `${name} 1700000000`, stderr: "" });
    await runtime.refreshTmuxFleetSnapshot();
    expect(await runtime.getTmuxSessionPresence(id)).toEqual({
      present: false,
      unresponsive: false,
    });
    expect(await runtime.getTmuxSessionPresence(name)).toEqual({
      present: true,
      unresponsive: false,
    });

    const delivery = vi.spyOn(
      service as unknown as { scheduleDeliveryRunner(id: string): void },
      "scheduleDeliveryRunner",
    );
    const view = await service.get(id);
    expect(view.sidecars).toContainEqual(expect.objectContaining({ name: "dev", alive: true }));
    expect(metadata.readSession(TEST_DATA_DIR, id)).toEqual(before);
    expect(view).toMatchObject({ status: "stopped", state: "stopped" });
    expect(view.error).toBeUndefined();
    expect(delivery).not.toHaveBeenCalled();
    expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
    expect(createTmuxSessionMock).not.toHaveBeenCalled();
    expect(killTmuxSessionMock).not.toHaveBeenCalled();
    delivery.mockRestore();
  });

  it("fences a readable resource observation from a replacement launch", async () => {
    const id = "abort-resource-owner-race";
    const name = `${id}--dev`;
    const record = runningSession({
      id,
      status: "stopped",
      stopReason: "runtime_lost",
      agentLaunchId: "original-launch",
      error: `Session status detection failed: Resource readout ${name}: ${diagnostic}`,
      errorSource: "other",
      queuedMessages: pending,
    });
    metadata.writeSession(TEST_DATA_DIR, record);
    const replacement = {
      ...record,
      agentLaunchId: "replacement-launch",
      queuedMessages: {
        messages: [...pending.messages, "replacement queue"],
        awaitingPrompt: true,
      },
    };
    mode = "absent";
    await runtime.refreshTmuxFleetSnapshot();
    writeSessionMock.mockClear();
    const reporting = service as unknown as {
      readReportingPaneState(
        name: string,
        owner: SessionRecord,
        readExists: () => Promise<boolean>,
      ): Promise<unknown>;
    };
    await reporting.readReportingPaneState(name, record, async () => {
      const exists = await runtime.sidecarTmuxAlive(id, "dev");
      metadata.writeSession(TEST_DATA_DIR, replacement);
      return exists;
    });
    expect(metadata.readSession(TEST_DATA_DIR, id)).toMatchObject(replacement);
    expect(writeSessionMock).not.toHaveBeenCalled();
    expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
    expect(createTmuxSessionMock).not.toHaveBeenCalled();
    expect(killTmuxSessionMock).not.toHaveBeenCalled();
  });

  it.each(["full", "dashboard"] as const)(
    "keeps a late reporting abort unknown and out of the %s cache",
    async (view) => {
      const id = "abort-late-sidecar";
      const name = `${id}--dev`;
      const record = runningSession({
        id,
        status: "stopped",
        stopReason: "runtime_lost",
        agentSessionId: "fixture-native-session",
        sidecarNames: ["dev"],
        queuedMessages: pending,
      });
      metadata.writeSession(TEST_DATA_DIR, record);
      mode = "absent";
      await runtime.refreshTmuxFleetSnapshot();
      const report = sidecarTmuxAliveMock.getMockImplementation();
      if (!report) throw new Error("Sidecar probe mock is missing");
      sidecarTmuxAliveMock.mockImplementationOnce(async (ownerId: string, sidecarName: string) => {
        expect(ownerId).toBe(id);
        expect(sidecarName).toBe("dev");
        expect(await runtime.getTmuxSessionPresence(id)).toEqual({
          present: false,
          unresponsive: false,
        });
        mode = "deadline_abort";
        await runtime.refreshTmuxFleetSnapshot();
        return report(ownerId, sidecarName);
      });
      if (view === "dashboard") await sessionServiceInternals(service).runDashboardCacheTick();
      const unknown = (await service.list({ view })).find((row) => row.id === id);
      if (view === "full") expect(unknown).not.toHaveProperty("coldPromptAvailable");
      expect(unknown).toMatchObject({ status: "stopped", state: "stopped" });
      expect(unknown?.error).toBeUndefined();
      expect(metadata.readSession(TEST_DATA_DIR, id)).toMatchObject({
        error: `Session status detection failed: Resource readout ${name}: ${diagnostic}`,
        errorSource: "other",
        queuedMessages: pending,
      });

      mode = "absent";
      await runtime.refreshTmuxFleetSnapshot();
      const recovered =
        view === "full"
          ? (await service.list({ view })).find((row) => row.id === id)
          : await summary(id, "stopped");
      expect(recovered).toMatchObject({ status: "stopped", state: "stopped" });
      expect(recovered?.error).toBeUndefined();
      if (view === "full") expect(recovered).toHaveProperty("coldPromptAvailable", true);
      const after = metadata.readSession(TEST_DATA_DIR, id);
      expect(after?.error).toBeUndefined();
      expect(after?.errorSource).toBeUndefined();
      expect(after?.queuedMessages).toEqual(pending);
    },
  );

  it.each(["deadline_abort", "abort"] as const)(
    "retains a %s diagnostic only in canonical metadata while the read is unknown",
    async (abortedMode) => {
      mode = abortedMode;
      await runtime.refreshTmuxFleetSnapshot();
      const id = "abort-parked";
      const record = runningSession({
        id,
        status: "stopped",
        stopReason: "runtime_lost",
        agentSessionId: "original-native-session",
        queuedMessages: pending,
      });
      metadata.writeSession(TEST_DATA_DIR, record);
      const before = metadata.readSession(TEST_DATA_DIR, id);
      const capacity = service.getAdmissionStartupSummary();
      expect(await runtime.getTmuxSessionPresence(id)).toEqual({
        present: false,
        unresponsive: abortedMode === "deadline_abort",
        diagnostic,
      });
      for (const row of await collect(id)) {
        expect(row).toMatchObject({ status: "stopped", state: "stopped" });
        expect(row?.error).toBeUndefined();
        expect(row).not.toHaveProperty("coldPromptAvailable");
      }
      expect(await summary(id, "stopped")).toMatchObject({ id, state: "stopped" });
      expect(await summary(id, "error")).toBeUndefined();
      expect(new SessionTransitions(TEST_DATA_DIR).observedState(id)).toBe("stopped");
      const retained = metadata.readSession(TEST_DATA_DIR, id);
      if (!retained) throw new Error("Fixture session disappeared");
      expect(retained).toEqual({
        ...before,
        updatedAt: retained.updatedAt,
        error: `Session status detection failed: ${diagnostic}`,
        errorSource: "runtime_probe",
      });
      metadata.writeSession(TEST_DATA_DIR, { ...retained, model: "fixture-unrelated-write" });
      expect(new SessionTransitions(TEST_DATA_DIR).observedState(id)).toBe("stopped");

      service.dispose();
      await newService();
      expect((await service.get(id)).error).toBeUndefined();
      expect(metadata.readSession(TEST_DATA_DIR, id)?.error).toBe(retained.error);
      expect(new SessionTransitions(TEST_DATA_DIR).observedState(id)).toBe("stopped");

      mode = "absent";
      await runtime.refreshTmuxFleetSnapshot();
      // Read through summary first to exercise the dashboard provenance cache.
      expect(await summary(id, "stopped")).toMatchObject({ id, state: "stopped" });
      const cleared = metadata.readSession(TEST_DATA_DIR, id);
      expect(cleared?.error).toBeUndefined();
      expect(cleared?.errorSource).toBeUndefined();
      expect(cleared?.model).toBe("fixture-unrelated-write");
      expect(cleared?.queuedMessages).toEqual(pending);
      expect(await service.get(id)).toMatchObject({ coldPromptAvailable: true });
      expect(service.getAdmissionStartupSummary()).toEqual(capacity);
      expect(createTmuxSessionMock).not.toHaveBeenCalled();
      expect(killTmuxSessionMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["runtime_probe", "Session status detection failed: " + diagnostic],
    [undefined, "Session status detection failed: " + diagnostic],
    ["other", "Session status detection failed: Resource readout abort-lost--dev: " + diagnostic],
  ] as const)(
    "clears a stale %s diagnostic on a runtime_lost record and repairs the journal projection",
    async (errorSource, error) => {
      const id = "abort-lost";
      const record = runningSession({
        id,
        status: "stopped",
        stopReason: "runtime_lost",
        error,
        ...(errorSource ? { errorSource } : {}),
        queuedMessages: pending,
      });
      metadata.writeSession(TEST_DATA_DIR, record);
      mode = "absent";
      await runtime.refreshTmuxFleetSnapshot();
      for (const row of await collect(id)) {
        expect(row).toMatchObject({ status: "stopped", state: "stopped", runtimeAlive: false });
        expect(row?.error).toBeUndefined();
      }
      const persisted = metadata.readSession(TEST_DATA_DIR, id);
      expect(persisted).toMatchObject({
        status: "stopped",
        stopReason: "runtime_lost",
        queuedMessages: pending,
      });
      expect(persisted?.error).toBeUndefined();
      expect(persisted?.errorSource).toBeUndefined();
      expect(new SessionTransitions(TEST_DATA_DIR).observedState(id)).toBe("stopped");
      service.dispose();
      await newService();
      for (const row of await collect(id))
        expect(row).toMatchObject({ status: "stopped", state: "stopped" });
    },
  );

  it.each([undefined, "other"] as const)(
    "preserves a real stopped %s failure and its queue across an observation abort",
    async (errorSource) => {
      const id = "abort-failure";
      metadata.writeSession(
        TEST_DATA_DIR,
        runningSession({
          id,
          status: "stopped",
          stopReason: "runtime_lost",
          error: "Provider request failed",
          ...(errorSource ? { errorSource } : {}),
          queuedMessages: pending,
        }),
      );
      for (const row of await collect(id))
        expect(row).toMatchObject({
          status: "stopped",
          state: "error",
          error: "Provider request failed",
        });
      expect(metadata.readSession(TEST_DATA_DIR, id)).toMatchObject({
        status: "stopped",
        error: "Provider request failed",
        queuedMessages: pending,
      });
      expect(createTmuxSessionMock).not.toHaveBeenCalled();
      expect(killTmuxSessionMock).not.toHaveBeenCalled();
    },
  );

  it("keeps the actual sidecar list-windows abort on the readout without poisoning the record", async () => {
    const id = "abort-sidecar";
    metadata.writeSession(
      TEST_DATA_DIR,
      runningSession({
        id,
        status: "stopped",
        stopReason: "runtime_lost",
        sidecarNames: ["dev"],
        sidecarPorts: { dev: { http: 12345 } },
        queuedMessages: pending,
      }),
    );
    for (const row of await collect(id)) {
      expect(row).toMatchObject({ status: "stopped", state: "stopped" });
      expect(row?.error).toBeUndefined();
    }
    const persisted = metadata.readSession(TEST_DATA_DIR, id);
    expect(persisted).toMatchObject({
      status: "stopped",
      stopReason: "runtime_lost",
      error: `Session status detection failed: Resource readout ${id}--dev: ${diagnostic}`,
      errorSource: "other",
      sidecarPorts: { dev: { http: 12345 } },
      queuedMessages: pending,
    });
    expect(new SessionTransitions(TEST_DATA_DIR).observedState(id)).toBe("stopped");
    mode = "absent";
    await runtime.refreshTmuxFleetSnapshot();
    for (const row of await collect(id)) expect(row?.error).toBeUndefined();
    expect(metadata.readSession(TEST_DATA_DIR, id)?.error).toBeUndefined();
    expect(metadata.readSession(TEST_DATA_DIR, id)?.errorSource).toBeUndefined();
  });

  it("keeps a preexisting unrelated resource-readout diagnostic distinguishable from the abort", async () => {
    const id = "abort-unrelated-readout";
    const error = `Session status detection failed: Resource readout ${id}--dev: tmux list-panes failed: Permission denied`;
    metadata.writeSession(
      TEST_DATA_DIR,
      runningSession({
        id,
        status: "stopped",
        stopReason: "runtime_lost",
        error,
        errorSource: "other",
        queuedMessages: pending,
      }),
    );
    for (const row of await collect(id))
      expect(row).toMatchObject({
        status: "stopped",
        state: "error",
        error,
      });
  });

  it("preserves an independent workspace observation failure over the stopped abort projection", async () => {
    const id = "abort-workspace";
    metadata.writeSession(
      TEST_DATA_DIR,
      runningSession({ id, status: "stopped", stopReason: "runtime_lost" }),
    );
    probeWorkspaceMock.mockReturnValue({
      exists: false,
      missing: false,
      diagnostic: "workspace stat failed: permission denied",
    });
    for (const row of await collect(id))
      expect(row).toMatchObject({ status: "stopped", state: "error" });
  });

  it.each(["reporting", "historical"] as const)(
    "reports a newer resource failure after a %s stopped observation abort",
    async (kind) => {
      const id = "abort-new-resource-failure";
      const prefix = `Session status detection failed: Resource readout ${id}--dev: `;
      const denied = "tmux list-windows failed: Permission denied";
      metadata.writeSession(
        TEST_DATA_DIR,
        runningSession({
          id,
          status: "stopped",
          stopReason: "runtime_lost",
          ...(kind === "reporting" ? { sidecarNames: ["dev"] } : {}),
          error: prefix + diagnostic,
          errorSource: "other",
          queuedMessages: pending,
        }),
      );
      if (kind === "reporting") {
        const { TmuxProbeUnknownError } = await import("../../src/runtime-tmux.js");
        sidecarTmuxAliveMock.mockRejectedValue(new TmuxProbeUnknownError(denied));
      } else {
        mode = "absent";
        await runtime.refreshTmuxFleetSnapshot();
        getTmuxSessionPresenceMock.mockImplementationOnce(async (target, options) => {
          const presence = await runtime.getTmuxSessionPresence(target, options);
          execFileAsync.mockRejectedValue(new Error("Permission denied"));
          await runtime.refreshTmuxFleetSnapshot();
          return presence;
        });
      }
      for (const row of await collect(id)) {
        expect(row).toMatchObject({ status: "stopped", state: "error", error: prefix + denied });
      }
      expect(metadata.readSession(TEST_DATA_DIR, id)).toMatchObject({
        error: prefix + denied,
        errorSource: "other",
        queuedMessages: pending,
      });
    },
  );

  it("separates an aborted observation from twice-confirmed running-session runtime loss", async () => {
    const id = "abort-live";
    metadata.writeSession(TEST_DATA_DIR, runningSession({ id, queuedMessages: pending }));
    await service.get(id);
    expect(metadata.readSession(TEST_DATA_DIR, id)).toMatchObject({
      status: "running",
      queuedMessages: pending,
    });
    expect(service.getAdmissionStartupSummary().liveCount).toBe(1);
    mode = "absent";
    await runtime.refreshTmuxFleetSnapshot();
    const observed = service.get(id);
    await vi.advanceTimersByTimeAsync(1_100);
    await observed;
    const persisted = metadata.readSession(TEST_DATA_DIR, id);
    expect(persisted).toMatchObject({
      status: "stopped",
      stopReason: "runtime_lost",
      queuedMessages: pending,
    });
    expect(persisted?.error).toBeUndefined();
    expect(persisted?.errorSource).toBeUndefined();
    expect(service.getAdmissionStartupSummary().liveCount).toBe(0);
    expect(createTmuxSessionMock).not.toHaveBeenCalled();
    expect(killTmuxSessionMock).not.toHaveBeenCalled();
  });

  it("refuses immediate delivery on an unknown operation and leaves its existing queue untouched", async () => {
    const id = "abort-send";
    metadata.writeSession(
      TEST_DATA_DIR,
      runningSession({
        id,
        status: "stopped",
        stopReason: "runtime_lost",
        queuedMessages: pending,
      }),
    );
    await expect(
      service.send(id, { message: "must not reach the pane", queue: false }),
    ).rejects.toThrow(diagnostic);
    expect(metadata.readSession(TEST_DATA_DIR, id)).toMatchObject({
      status: "stopped",
      stopReason: "runtime_lost",
      queuedMessages: pending,
    });
    expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
    expect(createTmuxSessionMock).not.toHaveBeenCalled();
    expect(killTmuxSessionMock).not.toHaveBeenCalled();
  });

  it("defers stale-diagnostic cleanup while a pending restore owns the record", async () => {
    const id = "abort-restore-pending";
    const record = runningSession({
      id,
      status: "stopped",
      stopReason: "runtime_lost",
      error: `Session status detection failed: ${diagnostic}`,
      errorSource: "runtime_probe",
      queuedMessages: pending,
    });
    metadata.writeSession(TEST_DATA_DIR, record);
    mode = "absent";
    await runtime.refreshTmuxFleetSnapshot();
    const internals = sessionServiceInternals(service);
    internals.lifecycle.begin("restore", [id]);
    const receipt = internals.lifecycle.snapshot(id);
    const before = metadata.readSession(TEST_DATA_DIR, id);
    writeSessionMock.mockClear();

    await internals.classifySessionRecord(record);

    expect(receipt.operation).toMatchObject({ action: "restore", phase: "pending" });
    expect(internals.lifecycle.snapshot(id)).toEqual(receipt);
    expect(metadata.readSession(TEST_DATA_DIR, id)).toEqual(before);
    expect(writeSessionMock).not.toHaveBeenCalled();
    expect(createTmuxSessionMock).not.toHaveBeenCalled();
    expect(killTmuxSessionMock).not.toHaveBeenCalled();
  });
});
