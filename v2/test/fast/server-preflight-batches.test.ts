import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { PreflightQuotaError, runSpawnPreflight } from "../../src/preflight.js";
import { startServer } from "../../src/server.js";
import { findFreePort } from "../helpers/common.js";

vi.mock(import("../../src/preflight.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  runSpawnPreflight: vi.fn(),
}));

it("allocates a preflight batch, returns quota refusals as blank previews and rejects unknown projects", async () => {
  const root = await mkdtemp(join(tmpdir(), "spur-preflight-http-"));
  const repo = join(root, "repo");
  await mkdir(repo);
  const port = await findFreePort();
  const config = join(root, "spur.yaml");
  await writeFile(
    config,
    `server:\n  host: 127.0.0.1\n  port: ${port}\ndataDir: ${join(root, "data")}\nworktreeDir: ${join(root, "worktrees")}\nprojects:\n  demo:\n    path: ${repo}\n    worktree: true\n    preflight:\n      prompt: Suggest a branch\n`,
  );
  const server = await startServer(config, { info: () => undefined, warn: () => undefined });
  try {
    const response = await fetch(`http://127.0.0.1:${port}/projects/demo/preflight-batches`, {
      method: "POST",
    });
    expect(response.status).toBe(200);
    const batch = (await response.json()) as { preflightBatchId: string };
    expect(batch.preflightBatchId).toMatch(/^[0-9a-f-]{36}$/);
    const previewUrl = `http://127.0.0.1:${port}/projects/demo/preflight`;
    for (const authAccountId of [17, " ", "unknown-profile"]) {
      const invalidAccount = await fetch(previewUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "hello", authAccountId }),
      });
      expect(invalidAccount.status).toBe(400);
    }
    expect(runSpawnPreflight).not.toHaveBeenCalled();
    const preview = await fetch(previewUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        prompt: "hello",
        preflightBatchId: batch.preflightBatchId,
        overrides: { worktree: false },
      }),
    });
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({
      preflightBatchId: batch.preflightBatchId,
      preflightTokenUsageView: { status: "measured", attemptCount: 0, totalTokens: 0 },
    });

    vi.mocked(runSpawnPreflight).mockRejectedValueOnce(
      Object.assign(new PreflightQuotaError("Usage limit reached", "", {}), {
        usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
      }),
    );
    const quotaPreview = await fetch(previewUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "hello", preflightBatchId: batch.preflightBatchId }),
    });
    expect(quotaPreview.status).toBe(200);
    expect(await quotaPreview.json()).toMatchObject({
      branch: null,
      preflightBatchId: batch.preflightBatchId,
      preflightTokenUsageView: { status: "measured", attemptCount: 1, totalTokens: 7 },
    });
    expect(
      (
        await fetch(`http://127.0.0.1:${port}/projects/missing/preflight-batches`, {
          method: "POST",
        })
      ).status,
    ).toBe(404);
  } finally {
    await server.stop();
  }
});
