import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { isPidAlive } from "../../src/process-tree.js";
import {
  listDetachedSessionOwners,
  terminateDetachedSessionProcesses,
} from "../../src/agent-processes.js";

// Real /proc boundary: detached (setsid) children carrying Spur markers.
// Only children this test spawned are ever signalled; markers use random ids.
const rand = () => randomBytes(8).toString("hex");

function spawnDetached(env: Record<string, string>): ChildProcess {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
    detached: true,
    stdio: "ignore",
    env: { PATH: process.env["PATH"] ?? "", ...env },
  });
  child.unref();
  return child;
}

async function waitDead(pid: number): Promise<boolean> {
  for (let i = 0; i < 50; i++) {
    if (!(await isPidAlive(pid))) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

describe.runIf(process.platform === "linux")(
  "terminateDetachedSessionProcesses (real /proc)",
  () => {
    const spawned: ChildProcess[] = [];
    afterEach(() => {
      for (const child of spawned.splice(0)) {
        if (child.pid !== undefined) {
          try {
            process.kill(child.pid, "SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }
    });

    it("kills the marked detached child and leaves sidecar and other-instance controls", async () => {
      const sessionId = `spur-${rand()}`;
      const toolDir = `/tmp/${rand()}/session-tools/${sessionId}`;
      const target = spawnDetached({
        SPUR_SESSION: sessionId,
        SPUR_SESSION_TOOL_DIR: toolDir,
        SPUR_AGENT_LAUNCH_ID: rand(),
      });
      const sidecar = spawnDetached({
        SPUR_SESSION: sessionId,
        SPUR_SESSION_TOOL_DIR: toolDir,
        SPUR_AGENT_LAUNCH_ID: "",
      });
      const otherInstance = spawnDetached({
        SPUR_SESSION: sessionId,
        SPUR_SESSION_TOOL_DIR: `/tmp/${rand()}/session-tools/${sessionId}`,
        SPUR_AGENT_LAUNCH_ID: rand(),
      });
      spawned.push(target, sidecar, otherInstance);
      const targetPid = target.pid;
      expect(targetPid).toBeGreaterThan(0);
      // Let each child's exec finish so /proc environ reflects the target env.
      await new Promise((resolve) => setTimeout(resolve, 300));

      const outcome = await terminateDetachedSessionProcesses(
        { sessionId, sessionToolDir: toolDir, tmuxServerPid: null },
        { hupGraceMs: 2_000, termGraceMs: 2_000, killGraceMs: 2_000 },
      );

      expect(outcome).toEqual({ status: "clear", matched: 1 });
      expect(await waitDead(targetPid as number)).toBe(true);
      expect(await isPidAlive(sidecar.pid as number)).toBe(true);
      expect(await isPidAlive(otherInstance.pid as number)).toBe(true);
    });

    it("with agentLaunchId kills launcher and its child of that launch, spares another launch", async () => {
      const sessionId = `spur-${rand()}`;
      const toolDir = `/tmp/${rand()}/session-tools/${sessionId}`;
      const launch = rand();
      const markers = (id: string) => ({
        SPUR_SESSION: sessionId,
        SPUR_SESSION_TOOL_DIR: toolDir,
        SPUR_AGENT_LAUNCH_ID: id,
      });
      // Launcher spawns a child that inherits the markers and prints its pid.
      const launcher = spawn(
        process.execPath,
        [
          "-e",
          "const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});console.log(c.pid);setInterval(()=>{},1000)",
        ],
        {
          detached: true,
          stdio: ["ignore", "pipe", "ignore"],
          env: { PATH: process.env["PATH"] ?? "", ...markers(launch) },
        },
      );
      launcher.unref();
      spawned.push(launcher);
      const childPid = await new Promise<number>((resolve, reject) => {
        launcher.stdout?.once("data", (chunk: Buffer) => resolve(Number(chunk.toString().trim())));
        launcher.once("error", reject);
      });
      spawned.push({ pid: childPid } as ChildProcess);
      const otherLaunch = spawnDetached(markers(rand()));
      spawned.push(otherLaunch);
      await new Promise((resolve) => setTimeout(resolve, 300));

      const outcome = await terminateDetachedSessionProcesses(
        { sessionId, sessionToolDir: toolDir, tmuxServerPid: null, agentLaunchId: launch },
        { hupGraceMs: 2_000, termGraceMs: 2_000, killGraceMs: 2_000 },
      );

      expect(outcome).toEqual({ status: "clear", matched: 2 });
      expect(await waitDead(launcher.pid as number)).toBe(true);
      expect(await waitDead(childPid)).toBe(true);
      expect(await isPidAlive(otherLaunch.pid as number)).toBe(true);
    });

    it("lists owners under this tool dir root", async () => {
      const sessionId = `spur-${rand()}`;
      const root = `/tmp/${rand()}/session-tools`;
      const foreignId = `spur-${rand()}`;
      const emptyId = `spur-${rand()}`;
      const noSessionId = `spur-${rand()}`;
      const children = [
        spawnDetached({
          SPUR_SESSION: sessionId,
          SPUR_SESSION_TOOL_DIR: `${root}/${sessionId}`,
          SPUR_AGENT_LAUNCH_ID: rand(),
        }),
        spawnDetached({
          SPUR_SESSION: foreignId,
          SPUR_SESSION_TOOL_DIR: `/tmp/${rand()}/session-tools/${foreignId}`,
          SPUR_AGENT_LAUNCH_ID: rand(),
        }),
        spawnDetached({
          SPUR_SESSION: emptyId,
          SPUR_SESSION_TOOL_DIR: `${root}/${emptyId}`,
          SPUR_AGENT_LAUNCH_ID: "",
        }),
        spawnDetached({
          SPUR_SESSION_TOOL_DIR: `${root}/${noSessionId}`,
          SPUR_AGENT_LAUNCH_ID: rand(),
        }),
      ];
      spawned.push(...children);
      await new Promise((resolve) => setTimeout(resolve, 300));

      const result = await listDetachedSessionOwners({
        toolDirFor: (id) => `${root}/${id}`,
        tmuxServerPid: null,
      });

      expect(result.status).toBe("ok");
      const ids = result.status === "ok" ? result.sessionIds : [];
      expect(ids).toContain(sessionId);
      expect(ids).not.toContain(foreignId);
      expect(ids).not.toContain(emptyId);
      expect(ids).not.toContain(noSessionId);
    });
  },
);
