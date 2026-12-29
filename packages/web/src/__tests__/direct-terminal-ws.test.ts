import { EventEmitter, once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachDirectTerminalWebSocket } from "../../server/direct-terminal-ws.js";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn<() => ReturnType<typeof mockPty>>() }));

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
vi.mock("node-pty", () => ({ spawn }));

function mockPty() {
  const events = new EventEmitter<{ data: [string]; exit: [{ exitCode: number }] }>();
  return {
    onData: (listener: (data: string) => void) => events.on("data", listener),
    onExit: (listener: (event: { exitCode: number }) => void) => events.on("exit", listener),
    write: vi.fn<(data: string) => void>(),
    resize: vi.fn<(cols: number, rows: number) => void>(),
    kill: vi.fn(() => events.emit("exit", { exitCode: 143 })),
    events,
  };
}

function nextMessage(ws: WebSocket) {
  return once(ws, "message", { signal: AbortSignal.timeout(2_000) });
}

function nextClose(ws: WebSocket) {
  return once(ws, "close", { signal: AbortSignal.timeout(2_000) });
}

async function expectInputAck(ws: WebSocket, id: string, data: string) {
  const message = nextMessage(ws);
  ws.send(JSON.stringify({ type: "input", id, data }));
  const [raw] = await message;
  expect(raw.toString()).toBe(JSON.stringify({ type: "ack", id }));
}

describe("attachDirectTerminalWebSocket", () => {
  let server: Server;
  let attached: ReturnType<typeof attachDirectTerminalWebSocket>;
  let port: number;
  const clients = new Set<WebSocket>();

  async function connectTerminal() {
    const pty = mockPty();
    spawn.mockReturnValueOnce(pty);
    const accepted = new Promise<WebSocket>((resolve) => attached.wss.once("connection", resolve));
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?session=fixture-agent`);
    clients.add(ws);
    ws.on("error", () => {});
    await once(ws, "open", { signal: AbortSignal.timeout(2_000) });
    return { ws, serverSocket: await accepted, pty };
  }

  beforeEach(async () => {
    spawn.mockReset();
    vi.stubEnv("SPUR_TMUX_SOCKET_NAME", "fixture");
    server = createServer((_request, response) => {
      response.writeHead(404);
      response.end("Not found");
    });
    attached = attachDirectTerminalWebSocket(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    attached.close();
    for (const client of clients) client.terminate();
    clients.clear();
    const closed = once(server, "close");
    server.close();
    await closed;
    vi.unstubAllEnvs();
  });

  it("accepts and then closes a /ws upgrade (connection handler runs)", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?session=`);
    const closed = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 2_000);
      ws.on("close", () => {
        clearTimeout(timer);
        resolve(true);
      });
      ws.on("error", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    expect(closed).toBe(true);
  });

  it("destroys upgrades on other paths instead of leaking the socket", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/not-the-terminal`);
    // No fallbackUpgrade configured, so the dispatcher must destroy the socket:
    // the client sees an error/close, never an open.
    const result = await new Promise<"open" | "error" | "close">((resolve) => {
      const timer = setTimeout(() => resolve("open"), 1_000);
      ws.on("open", () => {
        clearTimeout(timer);
        resolve("open");
      });
      ws.on("error", () => {
        clearTimeout(timer);
        resolve("error");
      });
      ws.on("close", () => {
        clearTimeout(timer);
        resolve("close");
      });
    });
    ws.terminate();
    expect(result).not.toBe("open");
  });

  it("forwards non-/ws upgrades to the configured fallback handler", async () => {
    const fallbackServer = createServer((_request, response) => {
      response.writeHead(404);
      response.end();
    });
    const fallbackPaths: string[] = [];
    const fallbackAttached = attachDirectTerminalWebSocket(fallbackServer, {
      fallbackUpgrade: (request, socket) => {
        fallbackPaths.push(new URL(request.url ?? "/", "ws://127.0.0.1").pathname);
        socket.destroy();
      },
    });
    await new Promise<void>((resolve) => fallbackServer.listen(0, "127.0.0.1", resolve));
    const fallbackPort = (fallbackServer.address() as AddressInfo).port;

    const ws = new WebSocket(`ws://127.0.0.1:${fallbackPort}/_next/webpack-hmr`);
    ws.on("error", () => {});
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 800);
      ws.on("close", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.on("error", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    ws.terminate();
    fallbackAttached.close();
    fallbackServer.close();

    expect(fallbackPaths).toContain("/_next/webpack-hmr");
  });

  it("deduplicates retries per connection and preserves raw input, resize and output", async () => {
    const first = await connectTerminal();
    const second = await connectTerminal();

    await expectInputAck(first.ws, "shared-id", "first input");
    await expectInputAck(first.ws, "shared-id", "first retry");

    second.ws.send("raw typing");
    second.ws.send(JSON.stringify({ type: "resize", cols: 96, rows: 40 }));
    await expectInputAck(second.ws, "shared-id", "second input");
    await expectInputAck(second.ws, "shared-id", "second retry");

    expect(first.pty.write.mock.calls).toEqual([["first input"]]);
    expect(second.pty.write.mock.calls).toEqual([["raw typing"], ["second input"]]);
    expect(first.pty.resize).not.toHaveBeenCalled();
    expect(second.pty.resize).toHaveBeenCalledExactlyOnceWith(96, 40);

    const output = nextMessage(second.ws);
    second.pty.events.emit("data", "second output");
    const [raw] = await output;
    expect(raw.toString()).toBe("second output");
  });

  it.each([0, 1])("keeps the other terminal live after connection %s closes", async (closing) => {
    const connections = [await connectTerminal(), await connectTerminal()];
    const closed = connections[closing]!;
    const survivor = connections[1 - closing]!;
    await expectInputAck(survivor.ws, "before-close", "before close");

    const detached = nextClose(closed.serverSocket);
    closed.ws.close();
    await detached;

    expect(closed.pty.kill).toHaveBeenCalledTimes(1);
    expect(survivor.ws.readyState).toBe(WebSocket.OPEN);
    await expectInputAck(survivor.ws, "after-close", "after close");
    expect(survivor.pty.write.mock.calls).toEqual([["before close"], ["after close"]]);
    expect(survivor.pty.kill).not.toHaveBeenCalled();
  });

  it("closes the owning socket on natural PTY exit and keeps the other terminal live", async () => {
    const survivor = await connectTerminal();
    const exiting = await connectTerminal();
    const closed = nextClose(exiting.ws);
    const detached = nextClose(exiting.serverSocket);

    exiting.pty.events.emit("exit", { exitCode: 7 });
    const [code, reason] = await closed;
    await detached;

    expect(code).toBe(1000);
    expect(reason.toString()).toBe("Terminal ended (7)");
    expect(exiting.pty.kill).not.toHaveBeenCalled();
    await expectInputAck(survivor.ws, "after-exit", "still attached");
    expect(survivor.pty.write).toHaveBeenCalledExactlyOnceWith("still attached");
  });

  it("releases a socket error once and ignores input after teardown", async () => {
    const { ws, serverSocket, pty } = await connectTerminal();
    const closed = nextClose(ws);

    serverSocket.emit("error", new Error("fixture socket error"));
    const detached = nextClose(serverSocket);
    serverSocket.emit("message", Buffer.from("late typing"));
    await Promise.all([closed, detached]);

    expect(pty.write).not.toHaveBeenCalled();
    expect(pty.kill).toHaveBeenCalledTimes(1);
  });

  it("shuts down every same-session connection without double-killing its PTY", async () => {
    const first = await connectTerminal();
    const second = await connectTerminal();
    const socketCloses = Promise.all([nextClose(first.ws), nextClose(second.ws)]);
    const serverClosed = once(attached.wss, "close", { signal: AbortSignal.timeout(2_000) });

    attached.close();
    const closes = await socketCloses;
    await serverClosed;

    for (const [code, reason] of closes) {
      expect(code).toBe(1005);
      expect(reason.toString()).toBe("");
    }
    expect(first.pty.kill).toHaveBeenCalledTimes(1);
    expect(second.pty.kill).toHaveBeenCalledTimes(1);
    expect(attached.wss.clients.size).toBe(0);
  });
});
