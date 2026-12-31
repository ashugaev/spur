// @vitest-environment node
import { once } from "node:events";
import {
  request,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { attachDirectTerminalWebSocket } from "./direct-terminal-ws.js";

const projects = Array.from({ length: 16 }, (_, index) => ({
  id: "project-" + index,
  name: "Synthetic project " + index,
}));
const tasks = [
  "Review the fixture results and summarize the observed behavior.",
  "Check the sample import and record any missing fields for follow-up.",
  "Verify the synthetic board and compare the expected session counts.",
  "Reconcile the sample records and document the current project status.",
  "Check the fixture cache and note which entries changed between reads.",
  "Review the local test results and write a short handoff for the next step.",
];
const sessions = Array.from({ length: 3_010 }, (_, index) => {
  const prompt = Array.from({ length: 21 }, (_, step) => {
    const task = tasks[(index + step) % tasks.length];
    const reference = ((index + 1) * (step + 7) * 3779) % 1_000_003;
    return task + " Fixture reference " + reference + ".";
  }).join("\n");
  const completed = index < 2_178;
  return {
    id: "session-" + index,
    project: projects[index % projects.length]?.id,
    agent: "codex",
    status: completed ? "completed" : "running",
    state: completed ? "stopped" : "working",
    prompt,
    originalTaskPrompt: prompt,
    lifecycle: { instanceId: "fixture-daemon", revision: 0, operation: null },
  };
});
const bundle = {
  lifecycleInstanceId: "fixture-daemon",
  sessions,
  projects,
  backlog: [],
  daemonAlive: true,
};
const bundledBody = Buffer.from(JSON.stringify(bundle));
const smallBody = Buffer.from(JSON.stringify({ ...bundle, sessions: [] }));
const errorBody = Buffer.from(JSON.stringify({ error: "Synthetic outage. ".repeat(100) }));
const cacheControl = "private, max-age=60";

function syntheticHandler(req: IncomingMessage, res: ServerResponse): void {
  const mode = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("fixture");
  const body = mode === "small" ? smallBody : mode === "error" ? errorBody : bundledBody;
  res.statusCode = mode === "error" ? 502 : 200;
  // Match the header array the custom server can receive from Next.
  res.setHeader("Content-Type", [
    mode === "text" ? "text/plain" : "application/json; charset=utf-8",
  ]);
  res.setHeader("Cache-Control", mode === "no-transform" ? "private, no-transform" : cacheControl);
  res.setHeader("Vary", "Origin");
  res.setHeader("Content-Length", body.byteLength);
  res.end(body);
}

vi.mock("next", () => ({
  default: () => ({
    prepare: async () => undefined,
    getRequestHandler: () => syntheticHandler,
  }),
}));
vi.mock("./direct-terminal-ws.js", () => ({ attachDirectTerminalWebSocket: vi.fn() }));
vi.mock("./tmux-utils.js", () => ({ findTmux: vi.fn() }));
vi.mock("./spur-instance.js", () => ({
  readSpurInstanceRuntimeConfig: () => ({
    uiPort: 0,
    daemonUrl: "http://127.0.0.1:1",
    tmuxSocketName: "synthetic-web",
    configPath: "synthetic-web",
  }),
}));

interface WireResponse {
  status: number | undefined;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

describe("custom web server session-list compression", () => {
  let server: Server | undefined;
  let port: number;

  beforeAll(async () => {
    vi.stubEnv("PORT", "");
    vi.stubEnv("WEB_HOST", "127.0.0.1");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SPUR_DAEMON_URL", "");
    vi.stubEnv("SPUR_TMUX_SOCKET_NAME", "");
    vi.stubEnv("SPUR_CONFIG", "");
    // Start the real entry point on an ephemeral loopback port with fixture handlers.
    await import("./web-server.js");
    server = vi.mocked(attachDirectTerminalWebSocket).mock.calls[0]?.[0];
    if (!server) throw new Error("Missing test web server");
    if (!server.listening) await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing loopback port");
    port = address.port;
  });

  afterAll(async () => {
    try {
      if (server) {
        const closingServer = server;
        await new Promise<void>((resolve, reject) => {
          closingServer.close((error) => (error ? reject(error) : resolve()));
        });
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  function read(path: string, encoding?: string, method = "GET"): Promise<WireResponse> {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port,
          path,
          method,
          agent: false,
          headers: encoding === undefined ? {} : { "Accept-Encoding": encoding },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.once("error", reject);
          response.once("end", () => {
            resolve({
              status: response.statusCode,
              headers: response.headers,
              body: Buffer.concat(chunks),
            });
          });
        },
      );
      req.once("error", reject);
      req.end();
    });
  }

  it("negotiates gzip and decodes to exactly the same bundled JSON as identity", async () => {
    const identity = await read("/api/sessions?fixture=large", "identity");
    const compressed = await read("/api/sessions?fixture=large", "gzip");

    expect(identity.status).toBe(200);
    expect(identity.headers["content-encoding"]).toBeUndefined();
    expect(identity.body.equals(bundledBody)).toBe(true);
    expect(compressed.status).toBe(200);
    expect(compressed.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(compressed.body).equals(identity.body)).toBe(true);
    for (const response of [identity, compressed]) {
      expect(response.headers.vary).toBe("Origin, Accept-Encoding");
      expect(response.headers["cache-control"]).toBe(cacheControl);
    }
    expect(compressed.body.byteLength).toBeLessThan(identity.body.byteLength);
    process.stdout.write(
      "Synthetic 3,010-session bundle, identity " +
        identity.body.byteLength +
        " bytes, gzip " +
        compressed.body.byteLength +
        " bytes\n",
    );
  });

  it.each([undefined, "gzip;q=0, identity"])(
    "keeps the response uncompressed for %s",
    async (encoding) => {
      const response = await read("/api/sessions", encoding);
      expect(response.status).toBe(200);
      expect(response.headers["content-encoding"]).toBeUndefined();
      expect(response.headers.vary).toBe("Origin, Accept-Encoding");
      expect(response.body.equals(bundledBody)).toBe(true);
    },
  );

  it.each([
    { path: "/api/sessions/fixture-1", method: "GET", body: bundledBody, status: 200 },
    { path: "/api/projects", method: "GET", body: bundledBody, status: 200 },
    { path: "/api/sessions", method: "POST", body: bundledBody, status: 200 },
    { path: "/api/sessions", method: "HEAD", body: Buffer.alloc(0), status: 200 },
    { path: "/api/sessions?fixture=error", method: "GET", body: errorBody, status: 502 },
    { path: "/api/sessions?fixture=text", method: "GET", body: bundledBody, status: 200 },
  ])("keeps $method $path untouched", async ({ path, method, body, status }) => {
    const response = await read(path, "gzip", method);
    expect(response.status).toBe(status);
    expect(response.headers["content-encoding"]).toBeUndefined();
    expect(response.headers["cache-control"]).toBe(cacheControl);
    expect(response.headers.vary).toBe("Origin");
    expect(response.body.equals(body)).toBe(true);
  });

  it("honors no-transform and leaves small JSON uncompressed", async () => {
    const untransformed = await read("/api/sessions?fixture=no-transform", "gzip");
    expect(untransformed.headers["content-encoding"]).toBeUndefined();
    expect(untransformed.headers["cache-control"]).toBe("private, no-transform");
    expect(untransformed.headers.vary).toBe("Origin");
    expect(untransformed.body.equals(bundledBody)).toBe(true);

    const small = await read("/api/sessions?fixture=small", "gzip");
    expect(small.headers["content-encoding"]).toBeUndefined();
    expect(small.headers.vary).toBe("Origin, Accept-Encoding");
    expect(small.body.equals(smallBody)).toBe(true);
  });
});
