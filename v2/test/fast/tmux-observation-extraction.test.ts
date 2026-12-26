import type * as ChildProcess from "node:child_process";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  baseConfig,
  disposeSessionServiceHarness,
  getTmuxSessionPresenceMock,
  killTmuxSessionMock,
  listServiceInstancesForSessionMock,
  createTmuxSessionMock,
  listSessionsMock,
  loadConfigMock,
  loadSessionServiceModule,
  readClaudeJsonlStateMock,
  readSessionMock,
  resetSessionServiceHarness,
  runningSession,
  sessionMetadataModule,
  sessionServiceInternals,
  sidecarTmuxAliveMock,
  tmuxPaneDeadMock,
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
  it.each([true, false])(
    "keeps the dashboard service issue and probes past a stopped service only with a hold=%s",
    async (hasHold) => {
      const id = "hold-desk-service-order";
      const heldName = `${id}--dev`;
      const reportingName = `${id}--svc--running`;
      const denied = "tmux list-panes failed: Permission denied";
      const record = runningSession({
        id,
        status: "stopped",
        stopReason: "runtime_lost",
        ...(hasHold
          ? {
              error: `Session status detection failed: Resource readout ${heldName}: ${diagnostic}`,
              errorSource: "other",
            }
          : {}),
        queuedMessages: pending,
      });
      metadata.writeSession(TEST_DATA_DIR, record);
      const original = metadata.readSession(TEST_DATA_DIR, id);
      const serviceRecord = {
        sessionId: id,
        project: record.project,
        command: "must never run",
        cwd: record.worktreePath,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      };
      listServiceInstancesForSessionMock.mockReturnValue([
        {
          ...serviceRecord,
          serviceId: "stopped",
          tmuxSession: `${id}--svc--stopped`,
          status: "stopped",
        },
        { ...serviceRecord, serviceId: "running", tmuxSession: reportingName, status: "running" },
      ]);
      execFileAsync.mockResolvedValue({
        stdout: `${heldName} 1700000000\n${reportingName} 1700000000`,
        stderr: "",
      });
      await runtime.refreshTmuxFleetSnapshot();
      const { TmuxProbeUnknownError } = await import("../../src/runtime-tmux.js");
      let reportingFailed = true;
      tmuxPaneDeadMock.mockImplementation(async (name: string) => {
        if (name === reportingName && reportingFailed) throw new TmuxProbeUnknownError(denied);
        return false;
      });
      const dashboard = async () => {
        await sessionServiceInternals(service).runDashboardCacheTick();
        return (await service.list({ view: "dashboard" })).find((row) => row.id === id);
      };
      const view = await dashboard();
      if (hasHold) {
        const error = `Session status detection failed: Resource readout ${reportingName}: ${denied}`;
        expect(await service.get(id)).toMatchObject({ state: "error", error });
        expect(view).toMatchObject({ state: "error", hasServiceIssues: true, error });
        expect(tmuxPaneDeadMock).toHaveBeenCalledWith(reportingName);
      } else {
        expect(view).toMatchObject({ state: "stopped", hasServiceIssues: true });
        expect(tmuxPaneDeadMock).not.toHaveBeenCalledWith(reportingName);
      }
      expect(metadata.readSession(TEST_DATA_DIR, id)).toEqual(original);

      reportingFailed = false;
      const recovered = await dashboard();
      expect(recovered).toMatchObject({ state: "stopped", hasServiceIssues: true });
      expect(recovered).not.toHaveProperty("error");
      expect(metadata.readSession(TEST_DATA_DIR, id)).toEqual(original);
    },
  );

  it.each(["sidecar", "service"] as const)(
    "keeps the held sidecar across an independent %s readout failure and recovery",
    async (kind) => {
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
        id: "hold-desk-anchor",
        status: "stopped",
        stopReason: "runtime_lost",
        worktreePath: TEST_DATA_DIR,
        sidecarNames: ["dev"],
        sidecarPorts: { dev: { http: 12345 } },
        sidecarProcs: { dev: { pid: 2_000_000_000, pgid: 2_000_000_000, starttime: 1 } },
      });
      const heldName = `${anchor.id}--dev`;
      const member = runningSession({
        id: "hold-desk-member",
        status: "stopped",
        stopReason: "runtime_lost",
        worktreePath: anchor.worktreePath,
        workspaceId: anchor.id,
        sidecarNames: kind === "sidecar" ? ["dev", "report"] : ["dev"],
        error: `Session status detection failed: Resource readout ${heldName}: ${diagnostic}`,
        errorSource: "other",
        queuedMessages: pending,
      });
      const reportingName = kind === "sidecar" ? `${member.id}--report` : "hold-registered-service";
      if (kind === "service") {
        listServiceInstancesForSessionMock.mockImplementation((_dataDir: string, id: string) =>
          id === member.id
            ? [
                {
                  sessionId: member.id,
                  project: member.project,
                  serviceId: "report",
                  command: "must never run",
                  cwd: member.worktreePath,
                  tmuxSession: reportingName,
                  status: "running",
                  createdAt: member.createdAt,
                  updatedAt: member.updatedAt,
                },
              ]
            : [],
        );
      }
      metadata.writeSession(TEST_DATA_DIR, anchor);
      metadata.writeSession(TEST_DATA_DIR, member);
      const readMember = () => {
        const latest = metadata.readSession(TEST_DATA_DIR, member.id);
        if (!latest) throw new Error("Missing fixture desk member");
        return latest;
      };
      const original = readMember();
      const denied = "tmux list-panes failed: Permission denied";
      const { TmuxProbeUnknownError } = await import("../../src/runtime-tmux.js");
      let reportingFailure: string | undefined;
      tmuxPaneDeadMock.mockImplementation(async (name: string) => {
        if (name === reportingName && reportingFailure)
          throw new TmuxProbeUnknownError(reportingFailure);
        return false;
      });
      execFileAsync.mockResolvedValue({
        stdout: `${heldName} 1700000000\n${reportingName} 1700000000`,
        stderr: "",
      });
      await runtime.refreshTmuxFleetSnapshot();
      expect(await runtime.getTmuxSessionPresence(heldName)).toEqual({
        present: true,
        unresponsive: false,
      });
      expect(await runtime.getTmuxSessionPresence(member.tmuxSession)).toEqual({
        present: false,
        unresponsive: false,
      });
      const resource = service as unknown as {
        memberRetainsResources(member: SessionRecord): Promise<boolean>;
        sessionWithReleasedSidecarPorts(session: SessionRecord): SessionRecord;
        teardownSessionSidecars(session: SessionRecord): Promise<void>;
      };
      const nativeSignal = vi.spyOn(process, "kill").mockImplementation(() => {
        throw new Error("Native signals forbidden in this fixture");
      });
      const expectResourceHold = async () => {
        expect.soft(readMember()).toEqual(original);
        expect.soft(await resource.memberRetainsResources(readMember())).toBe(true);
        expect
          .soft(resource.sessionWithReleasedSidecarPorts(anchor).sidecarPorts)
          .toEqual(anchor.sidecarPorts);
        await resource.teardownSessionSidecars(anchor);
        expect
          .soft(metadata.readSession(TEST_DATA_DIR, anchor.id)?.sidecarProcs)
          .toEqual(anchor.sidecarProcs);
        expect.soft(killTmuxSessionMock).not.toHaveBeenCalled();
      };
      try {
        expect(await service.get(member.id)).toMatchObject({ state: "stopped" });
        await expectResourceHold();

        reportingFailure = diagnostic;
        expect(await service.get(member.id)).toMatchObject({ state: "stopped" });
        await expectResourceHold();

        reportingFailure = denied;
        for (const row of await collect(member.id))
          expect.soft(row).toMatchObject({
            status: "stopped",
            state: "error",
            error: `Session status detection failed: Resource readout ${reportingName}: ${denied}`,
          });
        if (kind === "service") {
          expect
            .soft((await service.get(member.id)).services)
            .toContainEqual(
              expect.objectContaining({ serviceId: "report", state: "error", error: denied }),
            );
          const dashboard = (await service.list({ view: "dashboard" })).find(
            (row) => row.id === member.id,
          );
          expect.soft(dashboard).toMatchObject({ hasServiceIssues: true });
        }
        await expectResourceHold();

        reportingFailure = undefined;
        for (const row of await collect(member.id)) {
          expect.soft(row).toMatchObject({ status: "stopped", state: "stopped" });
          expect.soft(row?.error).toBeUndefined();
        }
        if (kind === "service") {
          const dashboard = (await service.list({ view: "dashboard" })).find(
            (row) => row.id === member.id,
          );
          expect.soft(dashboard).not.toHaveProperty("hasServiceIssues");
        }
        await expectResourceHold();

        killTmuxSessionMock.mockClear();
        execFileAsync.mockResolvedValue({ stdout: `${reportingName} 1700000000`, stderr: "" });
        await runtime.refreshTmuxFleetSnapshot();
        expect(
          await runtime.getTmuxSessionPresence(heldName, { alongside: member.tmuxSession }),
        ).toEqual({ present: false, alongsidePresent: false, unresponsive: false });
        expect((await service.get(member.id)).error).toBeUndefined();
        expect(readMember().error).toBeUndefined();
        expect(readMember().errorSource).toBeUndefined();
        expect(readMember().queuedMessages).toEqual(pending);
        expect(await resource.memberRetainsResources(readMember())).toBe(false);
        expect(resource.sessionWithReleasedSidecarPorts(anchor).sidecarPorts).toBeUndefined();
        await resource.teardownSessionSidecars(anchor);
        expect(killTmuxSessionMock).toHaveBeenCalledExactlyOnceWith(heldName);
        expect(metadata.readSession(TEST_DATA_DIR, anchor.id)?.sidecarProcs).toBeUndefined();
        expect(nativeSignal).not.toHaveBeenCalled();
      } finally {
        nativeSignal.mockRestore();
      }
    },
  );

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
  it("keeps an independent provider marker after healthy-primary abort recovery", async () => {
    const id = "hold-provider-marker";
    const name = `${id}--dev`;
    const marker = "2026-03-18T10:00:01.000Z";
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
        serverErrorAt: marker,
        queuedMessages: pending,
      }),
    );
    readClaudeJsonlStateMock.mockResolvedValue({
      state: "error",
      serverError: true,
      reader: { filePath: "fixture.jsonl", lastOffset: 0, lastMtimeMs: 0, tailRecords: [] },
    });
    execFileAsync.mockResolvedValue({ stdout: `${id} 1700000000`, stderr: "" });
    await runtime.refreshTmuxFleetSnapshot();
    expect(await runtime.getTmuxSessionPresence(name)).toEqual({
      present: false,
      unresponsive: false,
    });
    const runtimeOwner = runningSession({ id });
    expect(await sessionServiceInternals(service).readRuntimeSnapshot(runtimeOwner)).toMatchObject({
      runtimeAlive: true,
      paneUsable: true,
      processAlive: true,
      probeUnresponsive: false,
    });
    await service.get(id);
    const final = await service.get(id);
    expect(final).toMatchObject({ status: "running", state: "error" });
    expect(final.error).toBeUndefined();
    const persisted = metadata.readSession(TEST_DATA_DIR, id);
    expect(persisted).toMatchObject({
      status: "running",
      serverErrorAt: marker,
      queuedMessages: pending,
    });
    expect(persisted?.error).toBeUndefined();
    expect(persisted?.errorSource).toBeUndefined();
    expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
    expect(createTmuxSessionMock).not.toHaveBeenCalled();
    expect(killTmuxSessionMock).not.toHaveBeenCalled();
  });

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

  it.each(["detail", "dashboard"] as const)(
    "reports a workspace failure in the first %s that binds a named abort hold",
    async (kind) => {
      const id = "abort-workspace-while-binding";
      const denied = "workspace stat failed: permission denied";
      metadata.writeSession(
        TEST_DATA_DIR,
        runningSession({
          id,
          status: "stopped",
          stopReason: "runtime_lost",
          sidecarNames: ["dev"],
          queuedMessages: pending,
        }),
      );
      probeWorkspaceMock.mockReturnValue({ exists: false, missing: false, diagnostic: denied });
      if (kind === "dashboard") await sessionServiceInternals(service).runDashboardCacheTick();
      const view =
        kind === "detail"
          ? await service.get(id)
          : (await service.list({ view: "dashboard" })).find((row) => row.id === id);
      expect(view).toMatchObject({
        status: "stopped",
        state: "error",
        error: `Session status detection failed: ${denied}`,
        workspaceExists: false,
      });
      expect(view).not.toHaveProperty("coldPromptAvailable");
      expect(metadata.readSession(TEST_DATA_DIR, id)).toMatchObject({
        error: `Session status detection failed: Resource readout ${id}--dev: ${diagnostic}`,
        errorSource: "other",
        queuedMessages: pending,
      });
    },
  );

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
      const [detail, ...lists] = await collect(id);
      expect(detail).toMatchObject({ status: "stopped", state: "error", error: prefix + denied });
      for (const row of lists) {
        expect(row).toMatchObject({ status: "stopped", state: "error" });
        expect(row?.error).toContain(denied);
      }
      expect(metadata.readSession(TEST_DATA_DIR, id)).toMatchObject({
        error: prefix + diagnostic,
        errorSource: "other",
        queuedMessages: pending,
      });
    },
  );

  it("drops a transient readout failure when the original held owner changes during the read", async () => {
    const id = "abort-readout-owner-race";
    const heldName = `${id}--dev`;
    const reporter = `${id}--report`;
    const record = runningSession({
      id,
      status: "stopped",
      stopReason: "runtime_lost",
      agentLaunchId: "original-launch",
      sidecarNames: ["dev", "report"],
      error: `Session status detection failed: Resource readout ${heldName}: ${diagnostic}`,
      errorSource: "other",
      queuedMessages: pending,
    });
    metadata.writeSession(TEST_DATA_DIR, record);
    execFileAsync.mockResolvedValue({
      stdout: `${heldName} 1700000000\n${reporter} 1700000000`,
      stderr: "",
    });
    await runtime.refreshTmuxFleetSnapshot();
    const { TmuxProbeUnknownError } = await import("../../src/runtime-tmux.js");
    const replacement = { ...record, agentLaunchId: "replacement-launch" };
    tmuxPaneDeadMock.mockImplementation(async (name: string) => {
      if (name !== reporter) return false;
      metadata.writeSession(TEST_DATA_DIR, replacement);
      throw new TmuxProbeUnknownError("tmux list-panes failed: Permission denied");
    });
    const view = await service.get(id);
    expect(view).toMatchObject({ status: "stopped", state: "stopped" });
    expect(view.error).toBeUndefined();
    expect(metadata.readSession(TEST_DATA_DIR, id)).toMatchObject(replacement);
  });

  it("reports an independent failure in the same view that binds the original hold", async () => {
    const id = "abort-bind-first-sidecar";
    const sidecar = `${id}--dev`;
    const reporter = `${id}--report`;
    const denied = "tmux list-panes failed: Permission denied";
    metadata.writeSession(
      TEST_DATA_DIR,
      runningSession({
        id,
        status: "stopped",
        stopReason: "runtime_lost",
        sidecarNames: ["dev", "report"],
        queuedMessages: pending,
      }),
    );
    execFileAsync.mockResolvedValue({
      stdout: `${sidecar} 1700000000\n${reporter} 1700000000`,
      stderr: "",
    });
    await runtime.refreshTmuxFleetSnapshot();
    const { TmuxProbeUnknownError } = await import("../../src/runtime-tmux.js");
    sidecarTmuxAliveMock.mockImplementation(async (_ownerId: string, name: string) => {
      if (name === "dev") throw new TmuxProbeUnknownError(diagnostic);
      return true;
    });
    tmuxPaneDeadMock.mockRejectedValue(new TmuxProbeUnknownError(denied));
    expect(await service.get(id)).toMatchObject({
      state: "error",
      error: `Session status detection failed: Resource readout ${reporter}: ${denied}`,
    });
    expect(metadata.readSession(TEST_DATA_DIR, id)).toMatchObject({
      error: `Session status detection failed: Resource readout ${sidecar}: ${diagnostic}`,
      errorSource: "other",
      queuedMessages: pending,
    });
  });

  it.each(["full", "dashboard"] as const)(
    "keeps a coherent %s view when a second replacement invalidates collected evidence",
    async (kind) => {
      const id = "abort-after-collector-race";
      const heldName = `${id}--dev`;
      const reporter = `${id}--report`;
      const record = runningSession({
        id,
        status: "stopped",
        stopReason: "runtime_lost",
        agentLaunchId: "fixture-owner-0",
        sidecarNames: ["dev", "report"],
        error: `Session status detection failed: Resource readout ${heldName}: ${diagnostic}`,
        errorSource: "other",
        queuedMessages: pending,
      });
      metadata.writeSession(TEST_DATA_DIR, record);
      metadata.writeSession(
        TEST_DATA_DIR,
        runningSession({ id: "abort-race-desk-sibling", workspaceId: id, status: "completed" }),
      );
      execFileAsync.mockResolvedValue({
        stdout: `${heldName} 1700000000\n${reporter} 1700000000`,
        stderr: "",
      });
      await runtime.refreshTmuxFleetSnapshot();
      const { TmuxProbeUnknownError } = await import("../../src/runtime-tmux.js");
      tmuxPaneDeadMock.mockImplementation(async (name: string) => {
        if (name === reporter)
          throw new TmuxProbeUnknownError("tmux list-panes failed: Permission denied");
        return false;
      });
      type BuiltView = { view: { branch: string; state: string }; source: SessionRecord | null };
      const builders = service as unknown as {
        assembleDashboard(session: SessionRecord): Promise<BuiltView>;
        enrichWithClassified(session: SessionRecord): Promise<BuiltView>;
        requestScopedFields(...args: [SessionRecord, ...unknown[]]): Promise<unknown>;
        updateStateHistory(...args: [SessionRecord, ...unknown[]]): Promise<unknown>;
      };
      const postCollect = kind === "full" ? "requestScopedFields" : "updateStateHistory";
      const original = builders[postCollect].bind(service);
      let replacements = 0;
      vi.spyOn(builders, postCollect).mockImplementation(async (...args) => {
        const result = await original(...args);
        if (args[0].id === id) {
          const owner = `fixture-owner-${++replacements}`;
          metadata.writeSession(TEST_DATA_DIR, {
            ...record,
            agentLaunchId: owner,
            branch: owner,
            queuedMessages: { messages: [owner], awaitingPrompt: true },
          });
        }
        return result;
      });
      const { view, source } =
        kind === "full"
          ? await builders.enrichWithClassified(record)
          : await builders.assembleDashboard(record);
      expect(replacements).toBe(2);
      expect(view).toMatchObject({ branch: "fixture-owner-1", state: "stopped" });
      expect(view).not.toHaveProperty("error");
      if (kind === "full") {
        expect(view).toMatchObject({
          queuedMessages: { messages: ["fixture-owner-1"], awaitingPrompt: true },
          deskGroupMembers: expect.arrayContaining([
            expect.objectContaining({ id, state: "stopped" }),
          ]),
        });
      }
      expect(source).toBeNull();
      expect(metadata.readSession(TEST_DATA_DIR, id)).toMatchObject({
        branch: "fixture-owner-2",
        error: record.error,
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
