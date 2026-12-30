import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as OpenCode from "../../src/agents/opencode.js";
import type * as Claude from "../../src/agents/claude.js";

const { execFileMock, readOpenCodeJsonMock, claudeCapabilitiesMock } = vi.hoisted(() => ({
  execFileMock: vi.fn(),
  readOpenCodeJsonMock: vi.fn(),
  claudeCapabilitiesMock: vi.fn(),
}));
const originalPath = process.env["PATH"];

vi.mock("node:child_process", () => ({
  execFile: execFileMock,
  spawn: vi.fn(),
}));

vi.mock("../../src/agents/claude.js", async (importOriginal) => ({
  ...(await importOriginal<typeof Claude>()),
  discoverClaudeModelCapabilities: claudeCapabilitiesMock,
}));

vi.mock("../../src/agents/opencode.js", async (importOriginal) => ({
  ...(await importOriginal<typeof OpenCode>()),
  readOpenCodeJson: readOpenCodeJsonMock,
}));

import {
  listAgentModels,
  listAgentModelCatalog,
  parseCursorModelsOutput,
  pickCursorNormalModelId,
  resolveCursorLaunchModel,
  parseOpenCodeModelsOutput,
  validateOpenCodeModel,
  parseOpenCodeVerboseModelsOutput,
  resolveAgentReasoningEffort,
  AgentReasoningEffortError,
  AgentModelError,
  validateCodexModel,
} from "../../src/agents/models.js";
import type { ProviderReasoningEffort } from "../../src/types.js";

let openCodeBinSeq = 0;

beforeEach(() => {
  // OpenCode discovery is cached per command; a fresh command per test keeps
  // tests that mock different catalogs from sharing a cache entry.
  process.env["SPUR_OPENCODE_BIN"] = `opencode-model-test-${++openCodeBinSeq}`;
  execFileMock.mockReset();
  readOpenCodeJsonMock.mockReset();
  claudeCapabilitiesMock.mockReset().mockResolvedValue({
    fresh: true,
    models: [
      ...["opus", "sonnet", "fable"].map((value) => ({
        value,
        displayName: value.charAt(0).toUpperCase() + value.slice(1),
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
      })),
      { value: "haiku", displayName: "Haiku", supportsEffort: false, supportedEffortLevels: [] },
    ],
  });
});

describe("resolveAgentReasoningEffort", () => {
  it("uses authoritative Claude model capabilities for catalog and validation", async () => {
    const catalog = await listAgentModelCatalog("claude");
    expect(catalog.defaultReasoningEfforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(catalog.models.find((model) => model.id === "haiku")?.reasoningEfforts).toEqual([]);
    await expect(resolveAgentReasoningEffort("claude", "haiku", "high")).rejects.toThrow(
      "not available",
    );
    claudeCapabilitiesMock.mockRejectedValueOnce(new Error("offline"));
    expect((await listAgentModelCatalog("claude")).reasoningError).toContain("unavailable");
    claudeCapabilitiesMock.mockResolvedValueOnce(undefined);
    await expect(resolveAgentReasoningEffort("claude", "sonnet", "high")).resolves.toEqual({
      model: "sonnet",
    });
  });

  it("passes the actual workspace to Claude effort discovery", async () => {
    const opts = { dataDir: "/spur-data", workspacePath: "/worktrees/spur-1" };
    await expect(resolveAgentReasoningEffort("claude", "sonnet", "high", opts)).resolves.toEqual({
      model: "sonnet",
      reasoningEffort: "high",
    });
    expect(claudeCapabilitiesMock).toHaveBeenCalledWith({ ...opts, waitForProbe: false });
  });

  it("matches Claude custom IDs and resolved IDs without model-version tables", async () => {
    const models = [
      {
        value: "custom",
        resolvedModel: "resolved",
        displayName: "Fable",
        supportsEffort: true,
        supportedEffortLevels: ["max", "low", "max"],
      },
    ];
    claudeCapabilitiesMock.mockResolvedValue({ fresh: true, models });
    expect(
      (await listAgentModelCatalog("claude")).models.find((model) => model.id === "fable")
        ?.reasoningEfforts,
    ).toEqual(["low", "max"]);
    await expect(resolveAgentReasoningEffort("claude", "resolved", "max")).resolves.toEqual({
      model: "resolved",
      reasoningEffort: "max",
    });
    await expect(resolveAgentReasoningEffort("claude", "unadvertised", "max")).rejects.toThrow(
      "capabilities unavailable",
    );
    claudeCapabilitiesMock.mockResolvedValue({ fresh: false, models });
    await expect(resolveAgentReasoningEffort("claude", "resolved", "max")).resolves.toEqual({
      model: "resolved",
      reasoningEffort: "max",
    });
    await expect(resolveAgentReasoningEffort("claude", "resolved", "high")).rejects.toThrow(
      "not available",
    );
    await expect(resolveAgentReasoningEffort("claude", "unadvertised", "max")).resolves.toEqual({
      model: "unadvertised",
    });
  });

  it("advertises omitted-model Codex compatibility without inventing model rows", async () => {
    expect(await listAgentModelCatalog("codex")).toEqual({
      models: [],
      defaultReasoningEfforts: ["low", "medium", "high"],
    });
  });
  it.each(["low", "medium", "high", "xhigh", "max"] as const)(
    "accepts Claude %s",
    async (effort) => {
      await expect(resolveAgentReasoningEffort("claude", "opus", effort)).resolves.toEqual({
        model: "opus",
        reasoningEffort: effort,
      });
    },
  );

  it.each(["none", "minimal", "ultra"] as const)(
    "rejects unsupported Claude %s",
    async (effort) => {
      await expect(resolveAgentReasoningEffort("claude", "opus", effort)).rejects.toThrow(
        "not available",
      );
    },
  );

  it("rejects unknown runtime levels before discovery", async () => {
    await expect(
      resolveAgentReasoningEffort(
        "opencode",
        "provider/model",
        "unknown" as ProviderReasoningEffort,
      ),
    ).rejects.toThrow("Invalid reasoningEffort");
    expect(readOpenCodeJsonMock).not.toHaveBeenCalled();
  });

  it("rejects null fresh reasoning intent before provider discovery", async () => {
    await expect(
      resolveAgentReasoningEffort("claude", "sonnet", null as unknown as ProviderReasoningEffort),
    ).rejects.toThrow("Invalid reasoningEffort");
    expect(claudeCapabilitiesMock).not.toHaveBeenCalled();
  });

  it("classifies invalid effort as a client error", async () => {
    await expect(resolveAgentReasoningEffort("claude", undefined, "ultra")).rejects.toMatchObject({
      statusCode: 400,
    });
    await expect(resolveAgentReasoningEffort("claude", undefined, "ultra")).rejects.toBeInstanceOf(
      AgentReasoningEffortError,
    );
    await expect(resolveAgentReasoningEffort("claude", undefined, "high")).resolves.toEqual({
      reasoningEffort: "high",
    });
  });

  it("uses matching Codex supported_reasoning_levels", async () => {
    const dir = await mkdtemp(join(tmpdir(), "spur-codex-effort-"));
    await writeFile(
      join(dir, "models_cache.json"),
      JSON.stringify({
        models: [
          {
            slug: "current",
            visibility: "list",
            supported_reasoning_levels: [
              { effort: "high" },
              { effort: "ultra" },
              { effort: "unknown" },
              null,
            ],
          },
          { slug: "other", visibility: "list", supported_reasoning_levels: [{ effort: "max" }] },
          { slug: "hidden", visibility: "hidden", supported_reasoning_levels: [{ effort: "max" }] },
        ],
      }),
    );
    await expect(
      resolveAgentReasoningEffort("codex", "current", "ultra", { codexHomePath: dir }),
    ).resolves.toEqual({ model: "current", reasoningEffort: "ultra" });
    await expect(
      resolveAgentReasoningEffort("codex", "current", "max", { codexHomePath: dir }),
    ).rejects.toThrow("not available");
    await expect(
      resolveAgentReasoningEffort("codex", "current", "low", { codexHomePath: dir }),
    ).rejects.toThrow("not available");
    await expect(
      resolveAgentReasoningEffort("codex", "hidden", "max", { codexHomePath: dir }),
    ).resolves.toEqual({ model: "hidden", reasoningEffort: "max" });
    expect(
      (await listAgentModels("codex", { codexHomePath: dir })).map((model) => model.id),
    ).toEqual(["current", "other"]);
  });

  it.each(["missing", "malformed"])(
    "keeps low/medium/high compatibility for %s Codex cache",
    async (kind) => {
      const dir = await mkdtemp(join(tmpdir(), "spur-codex-effort-"));
      if (kind === "malformed") await writeFile(join(dir, "models_cache.json"), "{broken");
      await expect(
        resolveAgentReasoningEffort("codex", "current", "medium", { codexHomePath: dir }),
      ).resolves.toEqual({ model: "current", reasoningEffort: "medium" });
      await expect(
        resolveAgentReasoningEffort("codex", "current", "xhigh", { codexHomePath: dir }),
      ).rejects.toThrow("not available");
    },
  );

  function advertiseCursorModels(key: string): void {
    process.env["SPUR_CURSOR_BIN"] = `cursor-effort-${key}`;
    execFileMock.mockImplementation(
      (
        _cmd: string,
        _args: string[],
        _opts: unknown,
        cb: (error: Error | null, result: { stdout: string }) => void,
      ) =>
        cb(null, {
          stdout: [
            "auto - Auto",
            "family-high - High (current)",
            "family-xhigh - Extra High",
            "family-high-fast - High Fast",
            "family-xhigh-fast - Extra High Fast",
            "family-thinking-high - Thinking High",
            "family-thinking-max - Thinking Max",
            "legacy-extra-high - Extra High",
          ].join("\n"),
        }),
    );
  }

  it.each([
    ["family-high", "xhigh", "family-xhigh"],
    ["family-high-fast", "xhigh", "family-xhigh-fast"],
    ["family-thinking-high", "max", "family-thinking-max"],
    ["family", "high", "family-high"],
    ["legacy", "xhigh", "legacy-extra-high"],
    ["auto", "xhigh", "family-xhigh"],
  ] as const)("selects advertised alias for %s at %s", async (model, effort, expected) => {
    advertiseCursorModels(model);
    await expect(resolveAgentReasoningEffort("cursor", model, effort)).resolves.toEqual({
      model: expected,
      reasoningEffort: effort,
    });
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  it("replaces bracket effort once and preserves other parameters", async () => {
    advertiseCursorModels("bracket");
    await expect(
      resolveAgentReasoningEffort(
        "cursor",
        "family[context=1m,effort=low,fast=true,effort=high]",
        "xhigh",
      ),
    ).resolves.toEqual({
      model: "family[context=1m,fast=true,effort=xhigh]",
      reasoningEffort: "xhigh",
    });
  });

  it("rejects unsupported Cursor families and preserves fast mode on validation", async () => {
    advertiseCursorModels("reject");
    await expect(
      resolveAgentReasoningEffort("cursor", "family-thinking-high-fast", "max"),
    ).rejects.toThrow("not available");
    await expect(resolveAgentReasoningEffort("cursor", "unknown", "high")).rejects.toThrow(
      "not available",
    );
  });

  it("rejects unresolved Cursor Auto", async () => {
    process.env["SPUR_CURSOR_BIN"] = "cursor-effort-auto-only";
    execFileMock.mockImplementation(
      (
        _cmd: string,
        _args: string[],
        _opts: unknown,
        cb: (error: Error | null, result: { stdout: string }) => void,
      ) => cb(null, { stdout: "auto - Auto" }),
    );
    await expect(resolveAgentReasoningEffort("cursor", "auto", "high")).rejects.toThrow(
      "not available",
    );
  });

  const verboseModel = (variants: Record<string, unknown>) =>
    `provider/model\n${JSON.stringify({ id: "model", providerID: "provider", name: 'brace } and escaped \\"', variants }, null, 2)}\n`;

  it("returns every advertised OpenCode variant from one bounded discovery", async () => {
    readOpenCodeJsonMock.mockResolvedValue(
      verboseModel({ low: {}, high: { nested: { option: true } }, "custom-thinking": {} }),
    );
    await expect(
      resolveAgentReasoningEffort("opencode", "provider/model", "high"),
    ).resolves.toEqual({
      model: "provider/model",
      reasoningEffort: "high",
      variantNames: ["low", "high", "custom-thinking"],
    });
    expect(readOpenCodeJsonMock).toHaveBeenCalledExactlyOnceWith(["models", "--verbose"], {
      timeoutMs: 20_000,
    });
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("requires OpenCode model before discovery", async () => {
    await expect(resolveAgentReasoningEffort("opencode", undefined, "high")).rejects.toThrow(
      "requires a model",
    );
    expect(readOpenCodeJsonMock).not.toHaveBeenCalled();
  });

  it("wraps OpenCode discovery failure as a client error and retains its cause", async () => {
    process.env["SPUR_OPENCODE_BIN"] = process.execPath;
    const cause = new Error("models timed out");
    readOpenCodeJsonMock.mockRejectedValue(cause);
    await expect(
      resolveAgentReasoningEffort("opencode", "provider/model", "high"),
    ).rejects.toMatchObject({
      statusCode: 400,
      cause,
      message: "Cannot validate OpenCode reasoningEffort: model list unavailable",
    });
  });

  it("rejects unadvertised OpenCode level and model", async () => {
    readOpenCodeJsonMock.mockResolvedValue(verboseModel({ low: {}, custom: {} }));
    await expect(resolveAgentReasoningEffort("opencode", "provider/model", "high")).rejects.toThrow(
      "not available",
    );
    await expect(resolveAgentReasoningEffort("opencode", "provider/other", "low")).rejects.toThrow(
      'OpenCode model "provider/other" is not available',
    );
  });

  it.each([{ "": {}, high: {} }, { " ": {}, high: {} }, { high: null }, { high: [] }])(
    "rejects invalid OpenCode variant map %j",
    (variants) => {
      expect(parseOpenCodeVerboseModelsOutput(verboseModel(variants))).toEqual([]);
    },
  );

  it("parses balanced OpenCode blocks and skips malformed or mismatched model records", () => {
    const valid = verboseModel({ high: {} });
    expect(
      parseOpenCodeVerboseModelsOutput(
        `noise\nprovider/bad\n{broken}\nprovider/wrong\n{"id":"else","providerID":"provider","variants":{"high":{}}}\n${valid}`,
      ),
    ).toEqual([
      {
        id: "provider/model",
        label: "provider/model",
        variantNames: ["high"],
        reasoningEfforts: ["high"],
      },
    ]);
    expect(parseOpenCodeVerboseModelsOutput('provider/model\n{"variants":')).toEqual([]);
  });
});

afterEach(() => {
  delete process.env["SPUR_CURSOR_BIN"];
  delete process.env["SPUR_OPENCODE_BIN"];
  process.env["PATH"] = originalPath;
});

describe("listAgentModels claude", () => {
  it("returns the curated static list", async () => {
    const models = await listAgentModels("claude");
    expect(models.map((m) => m.id)).toEqual(["opus", "sonnet", "haiku", "fable"]);
    expect(models.find((m) => m.id === "opus")?.isDefault).toBeUndefined();
    expect(models.find((m) => m.id === "sonnet")?.isDefault).toBe(true);
  });

  it("returns curated choices before the web deadline when discovery stays pending", async () => {
    vi.useFakeTimers();
    try {
      claudeCapabilitiesMock.mockReturnValue(new Promise(() => {}));
      const catalog = listAgentModelCatalog("claude");
      await vi.advanceTimersByTimeAsync(22_000);
      expect(await catalog).toMatchObject({
        models: expect.arrayContaining([{ id: "sonnet", label: "Sonnet", isDefault: true }]),
        defaultReasoningEfforts: [],
        reasoningError: "Claude model capabilities unavailable",
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("listAgentModels codex", () => {
  it("parses models_cache.json with visibility filter and mapping", async () => {
    const dir = await mkdtemp(join(tmpdir(), "spur-codex-models-"));
    await writeFile(
      join(dir, "models_cache.json"),
      JSON.stringify({
        models: [
          { slug: "gpt-current", display_name: "Current GPT", visibility: "list" },
          { slug: "gpt-hidden", display_name: "Hidden", visibility: "hidden" },
          { slug: "no-name", visibility: "list" },
        ],
      }),
    );
    const models = await listAgentModels("codex", { codexHomePath: dir });
    expect(models).toEqual([
      { id: "gpt-current", label: "Current GPT", reasoningEfforts: ["low", "medium", "high"] },
      { id: "no-name", label: "no-name", reasoningEfforts: ["low", "medium", "high"] },
    ]);
  });

  it("returns no rows when the cache is missing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "spur-codex-nomodels-"));
    const models = await listAgentModels("codex", { codexHomePath: dir });
    expect(models).toEqual([]);
  });
});

describe("parseCursorModelsOutput", () => {
  it("parses id/label rows and flags the default", () => {
    const stdout = [
      "Available models",
      "",
      "auto - Auto",
      "composer-2.5 - Composer 2.5 (current)",
      "composer-2.5-fast - Composer 2.5 Fast (default)",
      "claude-opus-4-8-high - Opus 4.8 1M",
    ].join("\n");
    const models = parseCursorModelsOutput(stdout);
    expect(models).toEqual([
      { id: "auto", label: "Auto" },
      { id: "composer-2.5", label: "Composer 2.5", isCurrent: true },
      { id: "composer-2.5-fast", label: "Composer 2.5 Fast", isDefault: true },
      { id: "claude-opus-4-8-high", label: "Opus 4.8 1M" },
    ]);
  });
});

describe("listAgentModels cursor", () => {
  it("bounds the `cursor models` shell-out with a timeout, so a hung CLI can't stall the request indefinitely", async () => {
    process.env["SPUR_CURSOR_BIN"] = "cursor-agent-model-test-timeout";
    execFileMock.mockImplementation(
      (
        _cmd: string,
        _args: string[],
        _opts: { timeout?: number },
        cb: (err: Error | null) => void,
      ) => {
        cb(new Error("ETIMEDOUT"));
      },
    );
    const models = await listAgentModels("cursor");
    // Same graceful degrade as any other exec failure (e.g. cursor missing).
    expect(models).toEqual([{ id: "auto", label: "Auto", isDefault: true, reasoningEfforts: [] }]);
    // Asserted after the call, not inside the mock implementation: a thrown
    // expectation there would be swallowed by listCursorModels' catch-all
    // and silently pass as just another "exec failed" case.
    expect(execFileMock).toHaveBeenCalledTimes(1);
    const [, , opts] = execFileMock.mock.calls[0] as [string, string[], { timeout?: number }];
    expect(opts.timeout).toBe(5_000);
  });

  it("returns a fallback list when the exec fails", async () => {
    process.env["SPUR_CURSOR_BIN"] = "cursor-agent-model-test-missing";
    execFileMock.mockImplementation(
      (_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null) => void) => {
        cb(new Error("ENOENT"));
      },
    );
    const models = await listAgentModels("cursor");
    expect(models).toEqual([{ id: "auto", label: "Auto", isDefault: true, reasoningEfforts: [] }]);
  });

  it("dedupes concurrent calls onto a single exec instead of running `cursor models` twice", async () => {
    process.env["SPUR_CURSOR_BIN"] = "cursor-agent-model-test-concurrent";
    let resolveExec!: (result: { stdout: string }) => void;
    execFileMock.mockImplementation(
      (
        _cmd: string,
        _args: string[],
        _opts: unknown,
        cb: (err: Error | null, result: { stdout: string }) => void,
      ) => {
        resolveExec = (result) => cb(null, result);
      },
    );
    const first = listAgentModels("cursor");
    const second = listAgentModels("cursor");
    expect(execFileMock).toHaveBeenCalledTimes(1);
    resolveExec({ stdout: ["auto - Auto"].join("\n") });
    const [firstModels, secondModels] = await Promise.all([first, second]);
    expect(firstModels).toEqual([
      { id: "auto", label: "Auto", isDefault: true, reasoningEfforts: [] },
    ]);
    expect(secondModels).toEqual(firstModels);
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  it("evicts a rejected in-flight entry so a later call retries instead of being poisoned", async () => {
    process.env["SPUR_CURSOR_BIN"] = "cursor-agent-model-test-poison";
    execFileMock.mockImplementationOnce(
      (_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null) => void) => {
        cb(new Error("ENOENT"));
      },
    );
    const failed = await listAgentModels("cursor");
    expect(failed).toEqual([{ id: "auto", label: "Auto", isDefault: true, reasoningEfforts: [] }]);
    expect(execFileMock).toHaveBeenCalledTimes(1);

    execFileMock.mockImplementationOnce(
      (
        _cmd: string,
        _args: string[],
        _opts: unknown,
        cb: (err: Error | null, result: { stdout: string }) => void,
      ) => {
        cb(null, { stdout: "composer-2.5 - Composer 2.5 (current)" });
      },
    );
    const succeeded = await listAgentModels("cursor");
    expect(succeeded).toEqual([
      { id: "composer-2.5", label: "Composer 2.5", isCurrent: true, reasoningEfforts: [] },
    ]);
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });

  it("marks auto as Spur's Cursor default over CLI fast default", async () => {
    process.env["SPUR_CURSOR_BIN"] = "cursor-agent-model-test";
    execFileMock.mockImplementation(
      (
        _cmd: string,
        _args: string[],
        _opts: unknown,
        cb: (err: Error | null, result: { stdout: string }) => void,
      ) => {
        cb(null, {
          stdout: [
            "Available models",
            "auto - Auto",
            "composer-2.5 - Composer 2.5 (current)",
            "composer-2.5-fast - Composer 2.5 Fast (default)",
          ].join("\n"),
        });
      },
    );
    const models = await listAgentModels("cursor");
    expect(models).toEqual([
      { id: "auto", label: "Auto", isDefault: true, reasoningEfforts: [] },
      { id: "composer-2.5", label: "Composer 2.5", isCurrent: true, reasoningEfforts: [] },
      { id: "composer-2.5-fast", label: "Composer 2.5 Fast", reasoningEfforts: [] },
    ]);
  });
});

describe("pickCursorNormalModelId", () => {
  it("prefers the current non-fast model", () => {
    expect(
      pickCursorNormalModelId([
        { id: "auto", label: "Auto" },
        { id: "composer-2.5", label: "Composer 2.5", isCurrent: true },
        { id: "composer-2.5-fast", label: "Composer 2.5 Fast", isDefault: true },
      ]),
    ).toBe("composer-2.5");
  });
});

describe("resolveCursorLaunchModel", () => {
  it("resolves auto to the normal non-fast model", async () => {
    process.env["SPUR_CURSOR_BIN"] = "cursor-agent-model-test";
    execFileMock.mockImplementation(
      (
        _cmd: string,
        _args: string[],
        _opts: unknown,
        cb: (err: Error | null, result: { stdout: string }) => void,
      ) => {
        cb(null, {
          stdout: [
            "auto - Auto",
            "composer-2.5 - Composer 2.5 (current)",
            "composer-2.5-fast - Composer 2.5 Fast (default)",
          ].join("\n"),
        });
      },
    );
    await expect(resolveCursorLaunchModel("auto")).resolves.toBe("composer-2.5");
  });

  it("keeps an explicit fast model", async () => {
    await expect(resolveCursorLaunchModel("composer-2.5-fast")).resolves.toBe("composer-2.5-fast");
  });
});

describe("parseOpenCodeModelsOutput", () => {
  it("parses the pinned CLI's newline-delimited provider/model output", () => {
    const stdout = [
      "opencode/big-pickle",
      "digitalocean/fal-ai/flux/schnell",
      "anthropic/claude-sonnet-4",
      "",
    ].join("\n");
    expect(parseOpenCodeModelsOutput(stdout)).toEqual([
      { id: "opencode/big-pickle", label: "opencode/big-pickle" },
      {
        id: "digitalocean/fal-ai/flux/schnell",
        label: "digitalocean/fal-ai/flux/schnell",
      },
      { id: "anthropic/claude-sonnet-4", label: "anthropic/claude-sonnet-4" },
    ]);
  });

  it("reports a missing executable while validating an explicit model", async () => {
    process.env["SPUR_OPENCODE_BIN"] = "opencode-model-test-missing";
    process.env["PATH"] = "";
    readOpenCodeJsonMock.mockRejectedValue(new Error("ENOENT"));

    await expect(validateOpenCodeModel("openai/gpt-5")).rejects.toThrow(
      "opencode executable not found: opencode-model-test-missing; install it on PATH or set SPUR_OPENCODE_BIN to an executable path",
    );
  });

  it("keeps the validation-specific error when an available executable cannot list models", async () => {
    process.env["SPUR_OPENCODE_BIN"] = process.execPath;
    readOpenCodeJsonMock.mockRejectedValue(new Error("models failed"));

    await expect(validateOpenCodeModel("openai/gpt-5")).rejects.toThrow(
      'Cannot validate OpenCode model "openai/gpt-5": model list unavailable',
    );
  });

  it("reports the missing executable instead of returning an empty catalog", async () => {
    process.env["SPUR_OPENCODE_BIN"] = "opencode-model-test-missing";
    process.env["PATH"] = "";
    readOpenCodeJsonMock.mockRejectedValue(new Error("ENOENT"));

    await expect(listAgentModels("opencode")).rejects.toThrow(
      "opencode executable not found: opencode-model-test-missing; install it on PATH or set SPUR_OPENCODE_BIN to an executable path",
    );
  });

  it("rejects an explicit model when discovery returns no models", async () => {
    process.env["SPUR_OPENCODE_BIN"] = "opencode-model-test-empty";
    readOpenCodeJsonMock.mockResolvedValue("");

    await expect(validateOpenCodeModel("openai/gpt-5")).rejects.toThrow(
      'Cannot validate OpenCode model "openai/gpt-5": model list is empty',
    );
  });

  it("rejects an explicit model absent from the discovered catalog", async () => {
    process.env["SPUR_OPENCODE_BIN"] = "opencode-model-test-absent";
    readOpenCodeJsonMock.mockResolvedValue('openai/gpt-5\n{"id":"gpt-5","providerID":"openai"}\n');

    await expect(validateOpenCodeModel("openai/missing")).rejects.toThrow(
      'OpenCode model "openai/missing" is not available',
    );
  });

  it("accepts an explicit model present in the discovered catalog", async () => {
    process.env["SPUR_OPENCODE_BIN"] = "opencode-model-test-present";
    readOpenCodeJsonMock.mockResolvedValue('openai/gpt-5\n{"id":"gpt-5","providerID":"openai"}\n');

    await expect(validateOpenCodeModel("openai/gpt-5")).resolves.toBe("openai/gpt-5");
  });

  it("retains OpenCode models with missing or empty variants and exposes only canonical levels", async () => {
    readOpenCodeJsonMock.mockResolvedValue(
      [
        'provider/plain\n{"id":"plain","providerID":"provider"}',
        'provider/empty\n{"id":"empty","providerID":"provider","variants":{}}',
        'provider/effort\n{"id":"effort","providerID":"provider","variants":{"high":{},"low":{},"custom":{}}}',
      ].join("\n"),
    );
    const catalog = await listAgentModelCatalog("opencode");
    expect(catalog.models.map((model) => model.id)).toEqual([
      "provider/plain",
      "provider/empty",
      "provider/effort",
    ]);
    expect(catalog.models.map((model) => model.reasoningEfforts)).toEqual([
      [],
      [],
      ["low", "high"],
    ]);
    await expect(resolveAgentReasoningEffort("opencode", "provider/plain", "high")).rejects.toThrow(
      "not available",
    );
  });

  describe("discovery cache", () => {
    const stdout = 'provider/plain\n{"id":"plain","providerID":"provider"}\n';

    afterEach(() => {
      vi.useRealTimers();
    });

    it("serves sequential calls within the TTL from one launch", async () => {
      process.env["SPUR_OPENCODE_BIN"] = "opencode-model-test-cache-seq";
      readOpenCodeJsonMock.mockResolvedValue(stdout);

      await listAgentModels("opencode");
      await listAgentModels("opencode");
      await validateOpenCodeModel("provider/plain");

      expect(readOpenCodeJsonMock).toHaveBeenCalledTimes(1);
    });

    it("dedupes concurrent calls onto one launch", async () => {
      process.env["SPUR_OPENCODE_BIN"] = "opencode-model-test-cache-concurrent";
      let resolveJson!: (value: string) => void;
      readOpenCodeJsonMock.mockImplementation(
        () => new Promise<string>((resolve) => (resolveJson = resolve)),
      );

      const first = listAgentModels("opencode");
      const second = validateOpenCodeModel("provider/plain");
      await Promise.resolve();
      expect(readOpenCodeJsonMock).toHaveBeenCalledTimes(1);
      resolveJson(stdout);
      await expect(first).resolves.toHaveLength(1);
      await expect(second).resolves.toBe("provider/plain");
      expect(readOpenCodeJsonMock).toHaveBeenCalledTimes(1);
    });

    it("relaunches after the TTL expires", async () => {
      process.env["SPUR_OPENCODE_BIN"] = "opencode-model-test-cache-ttl";
      vi.useFakeTimers({ toFake: ["Date"] });
      readOpenCodeJsonMock.mockResolvedValue(stdout);

      await listAgentModels("opencode");
      vi.advanceTimersByTime(5 * 60 * 1000 - 1);
      await listAgentModels("opencode");
      expect(readOpenCodeJsonMock).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(2);
      await listAgentModels("opencode");
      expect(readOpenCodeJsonMock).toHaveBeenCalledTimes(2);
    });

    it("does not cache a failed launch", async () => {
      process.env["SPUR_OPENCODE_BIN"] = "opencode-model-test-cache-fail";
      readOpenCodeJsonMock.mockRejectedValueOnce(new Error("models failed"));
      await expect(listAgentModels("opencode")).rejects.toThrow();

      readOpenCodeJsonMock.mockResolvedValue(stdout);
      await expect(listAgentModels("opencode")).resolves.toHaveLength(1);
      expect(readOpenCodeJsonMock).toHaveBeenCalledTimes(2);
    });

    it("does not cache an empty catalog", async () => {
      process.env["SPUR_OPENCODE_BIN"] = "opencode-model-test-cache-empty";
      readOpenCodeJsonMock.mockResolvedValueOnce("");
      await expect(listAgentModels("opencode")).resolves.toEqual([]);

      readOpenCodeJsonMock.mockResolvedValue(stdout);
      await expect(listAgentModels("opencode")).resolves.toHaveLength(1);
      expect(readOpenCodeJsonMock).toHaveBeenCalledTimes(2);
    });
  });
});

describe("validateCodexModel", () => {
  const originalHome = process.env["HOME"];
  const cache = JSON.stringify({
    models: [
      { slug: "gpt-5", visibility: "list" },
      { slug: "secret", visibility: "hidden" },
    ],
  });

  async function setup(config?: string, cacheText: string | null = cache): Promise<string> {
    const home = await mkdtemp(join(tmpdir(), "spur-codex-home-"));
    const codexHome = join(home, "cache");
    await mkdir(codexHome);
    if (cacheText !== null) await writeFile(join(codexHome, "models_cache.json"), cacheText);
    if (config !== undefined) {
      await mkdir(join(home, ".codex"));
      await writeFile(join(home, ".codex", "config.toml"), config);
    }
    process.env["HOME"] = home;
    return codexHome;
  }

  afterEach(() => {
    process.env["HOME"] = originalHome;
  });

  it.each(["gpt-5", "secret"])("accepts cached slug %s", async (slug) => {
    const dir = await setup();
    await expect(validateCodexModel(slug, dir)).resolves.toBe(slug);
  });

  it("rejects an absent slug with a 400 error listing available slugs", async () => {
    const dir = await setup();
    const error: unknown = await validateCodexModel("auto", dir).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentModelError);
    expect((error as AgentModelError).statusCode).toBe(400);
    expect((error as AgentModelError).message).toBe(
      'Codex model "auto" is not available; available: gpt-5, secret',
    );
  });

  it.each([
    ["missing cache", null],
    ["malformed cache", "{broken"],
    ["empty cache", JSON.stringify({ models: [] })],
  ])("passes through for %s", async (_label, cacheText) => {
    const dir = await setup(undefined, cacheText);
    await expect(validateCodexModel("auto", dir)).resolves.toBe("auto");
  });

  it.each([
    ["double-quoted azure", 'model_provider = "azure"\n'],
    ["single-quoted azure", "model_provider = 'azure'\n"],
    ["top-level profile", 'profile = "x"\n'],
  ])("passes through when config.toml has %s", async (_label, config) => {
    const dir = await setup(config);
    await expect(validateCodexModel("auto", dir)).resolves.toBe("auto");
  });

  it.each([
    ["double-quoted openai", 'model_provider = "openai"\n'],
    ["single-quoted openai", "model_provider = 'openai'\n"],
    ["table-scoped provider", '[profiles.x]\nmodel_provider = "azure"\n'],
    ["comment only", '# model_provider = "azure"\n'],
  ])("still validates when config.toml has %s", async (_label, config) => {
    const dir = await setup(config);
    await expect(validateCodexModel("auto", dir)).rejects.toBeInstanceOf(AgentModelError);
  });

  it("validates when config.toml is absent", async () => {
    const dir = await setup();
    await expect(validateCodexModel("auto", dir, [])).rejects.toBeInstanceOf(AgentModelError);
  });

  it.each([
    [["--oss"]],
    [["--local-provider", "ollama"]],
    [["-p", "work"]],
    [["--profile", "work"]],
    [["--config", "profile=x"]],
    [["--local-provider=ollama"]],
    [["--profile=work"]],
    [["-c", 'model_provider="azure"']],
    [["--config=model_provider=azure"]],
    [["-c=profile=work"]],
    [["-cmodel_provider=azure"]],
  ])("passes through for codexArgs %j", async (args) => {
    const dir = await setup();
    await expect(validateCodexModel("auto", dir, args)).resolves.toBe("auto");
  });

  it.each([[["-c", "model_reasoning_effort=high"]], [["--sandbox", "read-only"]]])(
    "still validates for unrelated codexArgs %j",
    async (args) => {
      const dir = await setup();
      await expect(validateCodexModel("auto", dir, args)).rejects.toBeInstanceOf(AgentModelError);
    },
  );
});
