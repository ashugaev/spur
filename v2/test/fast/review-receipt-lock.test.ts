import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";
import { acquireReviewReceiptLock } from "../../src/review-receipt-lock.js";

test("holds legacy and live ownership, then reconciles an interrupted owner once", async () => {
  const directory = await mkdtemp(join(tmpdir(), "spur-review-receipt-lock-"));
  const lock = join(directory, "code.json.lock");
  try {
    await writeFile(lock, "");
    await expect(acquireReviewReceiptLock(lock)).rejects.toThrow("attempt-locked");
    expect(await readFile(lock, "utf8")).toBe("");
    await rm(lock);

    const release = await acquireReviewReceiptLock(lock);
    try {
      await expect(acquireReviewReceiptLock(lock)).rejects.toThrow("attempt-locked");
    } finally {
      release();
    }
    await expect(readFile(lock)).rejects.toMatchObject({ code: "ENOENT" });
    if (process.platform !== "linux") return;

    await writeFile(join(directory, "package.json"), '{"type":"module"}');
    for (const name of ["review-receipt-lock", "github-app"]) {
      const source = await readFile(new URL(`../../src/${name}.ts`, import.meta.url), "utf8");
      const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
      });
      await writeFile(join(directory, `${name}.js`), outputText);
    }
    const entry = join(directory, "holder.js");
    await writeFile(
      entry,
      [
        'import { acquireReviewReceiptLock } from "./review-receipt-lock.js";',
        "await acquireReviewReceiptLock(process.argv[2]);",
        "process.send('locked');",
        "process.on('message', () => {});",
      ].join("\n"),
    );
    const holder = fork(entry, [lock], {
      execArgv: [],
      env: {},
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    const exited = once(holder, "exit");
    let owner: string;
    try {
      const [ready] = await Promise.race([once(holder, "message"), exited]);
      expect(ready).toBe("locked");
      owner = await readFile(lock, "utf8");
      await expect(acquireReviewReceiptLock(lock)).rejects.toThrow("attempt-locked");
      expect(await readFile(lock, "utf8")).toBe(owner);
    } finally {
      holder.kill("SIGKILL");
      await exited;
    }

    const interrupted = JSON.parse(owner) as { scope: string; pid: number };
    await writeFile(lock, JSON.stringify({ ...interrupted, scope: "foreign" }));
    await expect(acquireReviewReceiptLock(lock)).rejects.toThrow("attempt-locked");
    await writeFile(lock, owner);
    const alias = join(directory, "alias");
    await symlink(directory, alias, "dir");
    const contenders = await Promise.allSettled([
      acquireReviewReceiptLock(lock),
      acquireReviewReceiptLock(join(alias, "code.json.lock")),
    ]);
    const recovered = contenders.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    try {
      expect(recovered).toHaveLength(1);
      await expect(acquireReviewReceiptLock(lock)).rejects.toThrow("attempt-locked");
    } finally {
      for (const releaseRecovered of recovered) releaseRecovered();
    }
    await expect(readFile(lock)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 10_000);
