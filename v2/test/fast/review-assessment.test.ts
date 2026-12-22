import { existsSync, writeFileSync, type PathLike } from "node:fs";
import type * as Fs from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GitHubApp, ReviewAppError, type AppAccess } from "../../src/github-app.js";
import { assessReview } from "../../src/review-app.js";
import { appendLaneAssessment, readLaneAssessment } from "../../src/review-assessment.js";
import { digest, type InterfaceAssessment } from "../../src/review-interface.js";
import { publishLaneState, readStateBody, stateBody } from "../../src/review-state.js";

const roots: string[] = [];
const volume = vi.hoisted(() => ({
  directory: "",
  machineId: "",
  layout: "ata" as "ata" | "btrfs" | "lvm" | "moved-stage",
  beforeStage: undefined as (() => void) | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof Fs>();
  const boot = "/proc/sys/kernel/random/boot_id";
  const mountInfo = "/proc/self/mountinfo";
  const ns = "/proc/self/ns";
  const fdPrefix = "/proc/self/fd/";
  const fdInfoPrefix = "/proc/self/fdinfo/";
  const sysBlock = "/sys/dev/block/";
  const ata = "/sys/devices/pci0000:00/0000:00:17.0/ata1/host0/target0:0:0/0:0:0:0/block/sda";
  const mapper = "/sys/devices/virtual/block/dm-0";
  const descriptors = new Map<number, "machine" | "receipt" | "staged">();
  const receiptDevice = () => (volume.layout === "lvm" ? 0xfd00n : 0x802n);
  const receiptBlock = () => (volume.layout === "lvm" ? "253:0" : "8:2");
  return {
    ...fs,
    openSync(path: PathLike, flags: string | number, mode?: number) {
      const fd = fs.openSync(path === "/etc/machine-id" ? volume.machineId : path, flags, mode);
      if (path === "/etc/machine-id") descriptors.set(fd, "machine");
      else if (path === volume.directory) descriptors.set(fd, "receipt");
      else if (String(path).endsWith("/owner")) descriptors.set(fd, "staged");
      return fd;
    },
    closeSync(fd: number) {
      descriptors.delete(fd);
      fs.closeSync(fd);
    },
    fstatSync(fd: number, options?: { bigint?: boolean }) {
      if (!options?.bigint) return fs.fstatSync(fd);
      const stat = fs.fstatSync(fd, { bigint: true });
      const role = descriptors.get(fd);
      if (role === "machine") {
        stat.uid = 0n;
        stat.dev = 0x801n;
      } else if (role === "staged" || role === "receipt") {
        if (role === "staged") volume.beforeStage?.();
        stat.dev = role === "staged" && volume.layout === "moved-stage" ? 0x803n : receiptDevice();
      }
      return stat;
    },
    lstatSync(path: PathLike, options?: { bigint?: boolean }) {
      if (!options?.bigint) return fs.lstatSync(path);
      const stat = fs.lstatSync(path, { bigint: true });
      if (path === volume.directory + "/code.json.lock") stat.dev = receiptDevice();
      return stat;
    },
    readFileSync(...args: Parameters<typeof fs.readFileSync>) {
      const [path] = args;
      if (path === boot) return "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
      if (path === mountInfo)
        return [
          "1 0 8:1 / / rw - ext4 /dev/sda1 rw",
          `2 1 ${receiptBlock()} / /state rw - ${volume.layout === "btrfs" ? "btrfs" : "ext4"} /dev/fixture rw`,
        ].join("\n");
      if (typeof path === "string" && path.startsWith(fdInfoPrefix))
        return `mnt_id:\t${descriptors.get(Number(path.slice(fdInfoPrefix.length))) === "machine" ? 1 : 2}\n`;
      if (path === ata + "/sda1/dev") return "8:1";
      if (path === ata + "/sda2/dev") return "8:2";
      if (path === mapper + "/dev") return "253:0";
      return fs.readFileSync(...args);
    },
    readlinkSync(path: PathLike) {
      if (path === ns + "/pid") return "pid:[4026531836]";
      if (path === ns + "/net") return "net:[4026531833]";
      return fs.readlinkSync(path);
    },
    realpathSync(path: PathLike) {
      if (path === sysBlock + "8:1") return ata + "/sda1";
      if (path === sysBlock + "8:2") return ata + "/sda2";
      if (path === sysBlock + "253:0") return mapper;
      return fs.realpathSync(path);
    },
    statfsSync(path: PathLike) {
      const name = String(path);
      if (path === boot || path === mountInfo || name.startsWith(fdInfoPrefix))
        return { type: 0x9fa0 };
      if (name.startsWith(sysBlock)) return { type: 0x62656572 };
      if (name.startsWith(fdPrefix))
        return { type: volume.layout === "btrfs" ? 0x9123683e : 0xef53 };
      return fs.statfsSync(path);
    },
  };
});

afterEach(async () => {
  volume.layout = "ata";
  volume.beforeStage = undefined;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const scope = {
  repo: "owner/repo",
  pr: 7,
  lane: "code",
  H: "a".repeat(40),
  B: "b".repeat(40),
} as const;
const session = "reviewer";
const attempt = "immutable-approval";
const contractDigest = "c".repeat(64);
const evidence = [{ status: "passed", evidence: "fixture passed" }];
const identity: AppAccess = {
  appId: 1,
  actor: "code[bot]",
  repositoryId: 2,
  installationId: 3,
  permissions: { pull_requests: "write", metadata: "read" },
};

function assessment(effect: string) {
  return {
    status: "required" as const,
    manifest: {
      version: 1 as const,
      repository: scope.repo,
      baseBranch: "main",
      surfaces: [
        { kind: "API" as const, id: "send", before: ["Before."], after: [effect], constraints: [] },
      ],
    },
    dispositions: [
      { path: "send.ts", callers: ["composer"], surfaceIds: ["send"], evidence: ["fixture"] },
    ],
  };
}

function note(id: number, body: string) {
  return {
    id,
    user: { login: identity.actor },
    performed_via_github_app: { id: identity.appId },
    created_at: "2026-12-21T12:30:00Z",
    updated_at: "2026-12-21T12:30:00Z",
    body,
  };
}

async function fixture(oldAssessment: InterfaceAssessment = assessment("Original scope.")) {
  const root = await mkdtemp(join(tmpdir(), "spur-assessment-"));
  roots.push(root);
  const directory = join(root, "owner", "repo", "7");
  await mkdir(directory, { recursive: true });
  volume.directory = directory;
  volume.machineId = join(root, "machine-id-fixture");
  await writeFile(volume.machineId, "a".repeat(32), { mode: 0o444 });
  const receipt = join(directory, "code.json");
  const receiptData = {
    repository: scope.repo,
    PR: scope.pr,
    ...scope,
    session,
    attempt,
    contractDigest,
    reviewId: 42,
    inputDigest: "original-input",
    status: "APPROVED",
    localVerdict: "APPROVED",
    evidence,
    coverage: null,
    appId: identity.appId,
    mutationStarted: true,
    feedbackPublication: { status: "confirmed" },
  };
  const raw = JSON.stringify(receiptData);
  await writeFile(receipt, raw);
  const original = stateBody({
    version: 1,
    ...scope,
    session,
    attempt,
    status: "APPROVED",
    reviewId: 42,
    evidenceDigest: digest({ rows: evidence, coverage: null }),
    assessment: oldAssessment,
  });
  const comments = [note(11, original)];
  const originalNative = {
    id: 42,
    commit_id: scope.H,
    state: "APPROVED",
    submitted_at: "2026-12-21T12:00:00Z",
    body: `Approved.\n\n<!--\n\nSpur review attempt: ${attempt}\nLane: code\nH: ${scope.H}\nB: ${scope.B}\nContractDigest: ${contractDigest}\nStatus: APPROVED\n-->\n\nWritten by Spur · ${session}`,
    user: { login: identity.actor },
  };
  const native = [originalNative];
  const files = [{ filename: "send.ts" }];
  const controls = {
    post: "ok",
    responses: [] as (number | "malformed" | "timeout")[],
    moved: false,
    failPreDispatch: false,
    failReadback: false,
    duplicateHistory: false,
    removeJournalBeforeReadback: false,
  };
  const journal = join(directory, `code-assessment-${attempt}.json`);
  const transport = vi.fn<typeof fetch>().mockImplementation(async (url, options) => {
    if (
      options?.method !== "POST" ||
      url !== "https://api.github.com/repos/owner/repo/issues/7/comments"
    )
      throw new Error("unexpected transport");
    const response = controls.responses.shift();
    if (response === "timeout") throw new Error("timed out writing comment");
    if (response === "malformed") return new Response("invalid JSON", { status: 201 });
    if (response === undefined) throw new Error("unexpected repeated write");
    return new Response(null, { status: response });
  });
  const app = new GitHubApp({ appId: 1, keyPath: "unused" }, scope.repo, transport);
  const request = app.request.bind(app);
  vi.spyOn(app, "authenticate").mockResolvedValue(identity);
  vi.spyOn(app, "history").mockImplementation(async (path) => {
    if (path.endsWith("/reviews")) return native.map((row) => ({ ...row }));
    if (path.endsWith("/files")) return [...files];
    if (path.endsWith("/comments"))
      return controls.duplicateHistory ? [...comments, comments[0]] : [...comments];
    throw new Error("unexpected history");
  });
  const send = vi.spyOn(app, "request").mockImplementation(async (path, method, value) => {
    if (path.endsWith("/pulls/7")) {
      if (controls.removeJournalBeforeReadback) {
        controls.removeJournalBeforeReadback = false;
        await rm(journal);
      }
      return {
        state: "open",
        head: {
          sha:
            controls.moved || (controls.failPreDispatch && existsSync(journal))
              ? "f".repeat(40)
              : scope.H,
          ref: "feature/test",
        },
        base: { sha: scope.B, ref: "main", repo: { full_name: scope.repo } },
        comments: comments.length,
        changed_files: 1,
      };
    }
    if (path.endsWith("/issues/7/comments") && method === "POST") {
      if (controls.post === "http") return request(path, method, value);
      if (controls.post === "unverified-status") throw new ReviewAppError("http-422");
      if (controls.post === "not-visible") throw new Error("delivery unknown");
      const body = (value as { body: string }).body;
      comments.push(note((comments.at(-1)?.id ?? 11) + 1, body));
      if (controls.post === "lost-response") throw new Error("response lost");
      return comments.at(-1);
    }
    if (path.includes("/issues/comments/") && !controls.failReadback)
      return comments.find(({ id }) => path.endsWith(`/${id}`));
    throw new Error("unreadable");
  });
  const input = {
    ...scope,
    session,
    attempt,
    contractDigest,
    receipt,
    assessment: assessment("Corrected scope."),
    original: {
      nativeBody: originalNative.body,
      assessmentDigest: digest(oldAssessment),
      inputDigest: () => "original-input",
    },
  };
  return {
    root,
    input,
    controls,
    original,
    originalNative,
    native,
    files,
    comments,
    receipt,
    receiptData,
    raw,
    send,
    transport,
    app,
    read: () => readLaneAssessment(app, identity, root, scope),
    append: () => appendLaneAssessment(app, identity, root, input),
    posts: () => send.mock.calls.filter(([, method]) => method === "POST"),
    journal,
  };
}

describe("authenticated assessment-only transport", () => {
  it.each(["ok", "lost-response"])("local ATA appends once: %s", async (post) => {
    const test = await fixture();
    test.controls.post = post;
    expect(await test.read()).toEqual(assessment("Original scope."));
    const result = await test.append();
    expect(result).toMatchObject({ status: "CONFIRMED", commentId: 12 });
    expect(await test.append()).toEqual(result);
    expect(await test.read()).toEqual(test.input.assessment);
    await publishLaneState(test.app, readStateBody(test.original));
    expect(test.posts()).toHaveLength(1);
    expect(await readFile(test.receipt, "utf8")).toEqual(test.raw);
    expect(test.comments[0]?.body).toEqual(test.original);
    expect(await readFile(`${test.journal}.confirmed`, "utf8")).toBe("12");
    test.input.assessment = assessment("Incompatible second attempt.");
    await expect(test.append()).rejects.toThrow("assessment-attempt-conflict");
    expect(test.posts()).toHaveLength(1);
  });

  it.each(["btrfs", "lvm", "moved-stage"] as const)(
    "refuses a fresh correction on %s before linking a lock, recording intent or dispatch",
    async (layout) => {
      const test = await fixture();
      volume.layout = layout;
      await expect(test.append()).rejects.toMatchObject({
        category: "receipt-reboot-custody-unproven",
        message: expect.stringContaining("Ask the operator to verify receipt storage"),
      });
      expect(test.posts()).toHaveLength(0);
      expect(test.transport).not.toHaveBeenCalled();
      expect(await readdir(dirname(test.receipt))).toEqual(["code.json"]);
      expect(await readFile(test.receipt, "utf8")).toBe(test.raw);
    },
  );

  it("only reads back an existing UNKNOWN on unproven storage, even with a held lock", async () => {
    const test = await fixture();
    test.controls.post = "not-visible";
    const unknown = await test.append();
    expect(unknown.status).toBe("UNKNOWN");
    const journal = await readFile(test.journal, "utf8");
    volume.layout = "btrfs";
    const lock = `${test.receipt}.lock`;
    await writeFile(lock, "original lock");

    expect(await test.append()).toEqual(unknown);
    test.comments.push(note(12, journal));
    expect(await test.append()).toMatchObject({ status: "CONFIRMED", commentId: 12 });
    expect(test.posts()).toHaveLength(1);
    expect(await readFile(lock, "utf8")).toBe("original lock");
    expect(await readFile(test.journal, "utf8")).toBe(journal);
    expect(await readFile(test.receipt, "utf8")).toBe(test.raw);
  });

  it("never dispatches after observing a journal that disappears during readback", async () => {
    const test = await fixture();
    test.controls.post = "not-visible";
    const unknown = await test.append();
    expect(unknown.status).toBe("UNKNOWN");
    test.controls.removeJournalBeforeReadback = true;
    expect(await test.append()).toEqual(unknown);
    expect(test.posts()).toHaveLength(1);
    expect(await readdir(dirname(test.receipt))).toEqual(["code.json"]);
  });

  it("reconciles an exact journal that appears at custody refusal without dispatch", async () => {
    const test = await fixture();
    test.controls.post = "not-visible";
    const unknown = await test.append();
    expect(unknown.status).toBe("UNKNOWN");
    const journal = await readFile(test.journal, "utf8");
    await rm(test.journal);
    const lock = `${test.receipt}.lock`;
    await writeFile(lock, "original lock");
    volume.layout = "lvm";
    volume.beforeStage = () => writeFileSync(test.journal, journal, { flag: "wx" });

    expect(await test.append()).toEqual(unknown);
    expect(test.posts()).toHaveLength(1);
    expect(await readFile(lock, "utf8")).toBe("original lock");
    expect(await readFile(test.journal, "utf8")).toBe(journal);
  });

  it("keeps an invisible attempt UNKNOWN without another POST or legacy fallback", async () => {
    const test = await fixture();
    test.controls.post = "not-visible";
    const result = await test.append();
    expect(result).toMatchObject({ status: "UNKNOWN" });
    expect(existsSync(test.journal)).toBe(true);
    expect(existsSync(`${test.journal}.aborted`)).toBe(false);
    expect(await test.append()).toEqual(result);
    await expect(test.read()).rejects.toThrow("history-unverified");
    test.controls.moved = true;
    expect(await test.append()).toEqual(result);
    expect(test.posts()).toHaveLength(1);
  });

  it.each([400, 403, 404, 410, 422])(
    "records a definitive GitHub %s rejection without holding the original",
    async (httpStatus) => {
      const test = await fixture();
      test.controls.post = "http";
      test.controls.responses.push(httpStatus);
      const result = await test.append();
      expect(result).toMatchObject({ status: "REJECTED", httpStatus });
      expect(await readFile(`${test.journal}.rejected`, "utf8")).toEqual(
        `${result.correctionDigest}:${httpStatus}`,
      );
      expect(existsSync(`${test.journal}.aborted`)).toBe(false);
      expect(await test.read()).toEqual(assessment("Original scope."));
      expect(await test.append()).toEqual(result);
      expect(test.transport).toHaveBeenCalledTimes(1);
      expect(await readFile(test.receipt, "utf8")).toEqual(test.raw);

      test.comments.push(note(12, await readFile(test.journal, "utf8")));
      await expect(test.read()).rejects.toThrow("history-unverified");
      await expect(test.append()).rejects.toThrow("history-unverified");
      expect(test.transport).toHaveBeenCalledTimes(1);
    },
  );

  it("refreshes a rejected authorization once and retains the resulting delivery state", async () => {
    const test = await fixture();
    test.controls.post = "http";
    test.controls.responses.push(401, 401);
    const result = await test.append();
    expect(result).toMatchObject({ status: "REJECTED", httpStatus: 401 });
    expect(await test.append()).toEqual(result);
    expect(test.transport).toHaveBeenCalledTimes(2);
  });

  it.each(
    ([[408], [409], [429], [500], [504], ["timeout"], ["malformed"], [401, 502]] as const).map(
      (responses) => ({ responses }),
    ),
  )("does not treat $responses delivery as a definitive rejection", async ({ responses }) => {
    const test = await fixture();
    test.controls.post = "http";
    test.controls.responses.push(...responses);
    const result = await test.append();
    expect(result).toMatchObject({ status: "UNKNOWN" });
    expect(existsSync(`${test.journal}.rejected`)).toBe(false);
    await expect(test.read()).rejects.toThrow("history-unverified");
    expect(await test.append()).toEqual(result);
    expect(test.transport).toHaveBeenCalledTimes(responses.length);
  });

  it("does not trust a rejection category without an HTTP response", async () => {
    const test = await fixture();
    test.controls.post = "unverified-status";
    const result = await test.append();
    expect(result).toMatchObject({ status: "UNKNOWN" });
    expect(existsSync(`${test.journal}.rejected`)).toBe(false);
    expect(await test.append()).toEqual(result);
    expect(test.posts()).toHaveLength(1);
  });

  it("records a definite abort after intent but before App dispatch", async () => {
    const test = await fixture();
    test.controls.failPreDispatch = true;
    const result = await test.append();
    expect(result).toMatchObject({ status: "ABORTED" });
    expect(await readFile(`${test.journal}.aborted`, "utf8")).toEqual(result.correctionDigest);
    expect(await readFile(test.receipt, "utf8")).toEqual(test.raw);

    test.controls.failPreDispatch = false;
    expect(await test.append()).toEqual(result);
    expect(await test.read()).toEqual(assessment("Original scope."));
    expect(test.posts()).toHaveLength(0);

    test.comments.push(note(12, await readFile(test.journal, "utf8")));
    await expect(test.read()).rejects.toThrow("history-unverified");
    await expect(test.append()).rejects.toThrow("history-unverified");

    test.comments.pop();
    await rm(`${test.journal}.aborted`);
    expect(await test.append()).toMatchObject({ status: "UNKNOWN" });
    await expect(test.read()).rejects.toThrow("history-unverified");
    expect(test.posts()).toHaveLength(0);
  });

  it.each(["tampered", "also-confirmed"])("refuses a %s abort marker", async (change) => {
    const test = await fixture();
    test.controls.failPreDispatch = true;
    expect(await test.append()).toMatchObject({ status: "ABORTED" });
    test.controls.failPreDispatch = false;
    if (change === "tampered") await writeFile(`${test.journal}.aborted`, "wrong digest");
    else await writeFile(`${test.journal}.confirmed`, "12");
    await expect(test.read()).rejects.toThrow("invalid-assessment-journal");
    await expect(test.append()).rejects.toThrow("invalid-assessment-journal");
    expect(test.posts()).toHaveLength(0);
  });

  it.each(["N/A", "unknown"] as const)(
    "refuses a %s original before intent or App POST",
    async (status) => {
      const oldAssessment = { ...assessment("Before."), status };
      const test = await fixture(oldAssessment);
      const noNetwork = vi.fn<typeof fetch>().mockRejectedValue(new Error("unexpected transport"));
      await expect(
        assessReview(
          {
            repositories: [scope.repo],
            receiptRoot: test.root,
            code: { appId: identity.appId, keyPath: "unused" },
            browser: { appId: 2, keyPath: "unused" },
          },
          {
            ...test.input,
            original: {
              ...test.input,
              status: "APPROVED",
              verdict: "APPROVED",
              assessment: oldAssessment,
              body: "App review.",
              rows: evidence,
              coverage: null,
            },
          },
          session,
          noNetwork,
        ),
      ).rejects.toThrow("assessment-original-not-required");
      expect(noNetwork).not.toHaveBeenCalled();
      await expect(test.append()).rejects.toThrow("assessment-original-not-required");
      expect(existsSync(test.journal)).toBe(false);
      expect(test.posts()).toHaveLength(0);
    },
  );

  it("keeps an authenticated dismissed approval as history under a fresh approval", async () => {
    const test = await fixture();
    expect(await test.append()).toMatchObject({ status: "CONFIRMED", commentId: 12 });
    const historical = test.originalNative;
    historical.state = "DISMISSED";
    await expect(test.read()).rejects.toThrow("stale-lane-assessment");

    const freshAttempt = "fresh-approval";
    const freshAssessment = assessment("Fresh scope.");
    const freshNative = {
      ...historical,
      id: 43,
      state: "APPROVED",
      submitted_at: "2026-12-21T13:00:00Z",
      body: historical.body.replace(attempt, freshAttempt),
    };
    test.native.push(freshNative);
    test.comments.push(
      note(
        13,
        stateBody({
          ...readStateBody(test.original),
          attempt: freshAttempt,
          reviewId: freshNative.id,
          assessment: freshAssessment,
        }),
      ),
    );
    expect(await test.read()).toEqual(freshAssessment);
    await writeFile(
      test.receipt,
      JSON.stringify({ ...test.receiptData, attempt: freshAttempt, reviewId: freshNative.id }),
    );
    const freshInput = {
      ...test.input,
      attempt: freshAttempt,
      assessment: assessment("Fresh corrected scope."),
      original: {
        ...test.input.original,
        nativeBody: freshNative.body,
        assessmentDigest: digest(freshAssessment),
      },
    };
    await expect(
      appendLaneAssessment(test.app, identity, test.root, freshInput),
    ).resolves.toMatchObject({
      status: "CONFIRMED",
      commentId: 14,
    });
    expect(await test.read()).toEqual(freshInput.assessment);
    expect(test.posts()).toHaveLength(2);

    historical.body = historical.body.replace("Status: APPROVED", "Status: CHANGES_REQUESTED");
    await expect(test.read()).rejects.toThrow("stale-lane-assessment");
  });

  it("recovers a visible correction after direct readback becomes available", async () => {
    const test = await fixture();
    test.controls.failReadback = true;
    expect(await test.append()).toMatchObject({ status: "UNKNOWN" });
    await expect(test.read()).rejects.toThrow("unreadable");
    test.controls.failReadback = false;
    expect(await test.append()).toMatchObject({ status: "CONFIRMED", commentId: 12 });
    expect(test.posts()).toHaveLength(1);
  });

  it.each(["deleted", "changed", "reposted"])(
    "holds a confirmed but %s correction",
    async (change) => {
      const test = await fixture();
      expect(await test.append()).toMatchObject({ status: "CONFIRMED" });
      const correction = test.comments.pop();
      if (!correction) throw new Error("missing correction");
      if (change === "changed")
        test.comments.push({ ...correction, body: `${correction.body}\nchanged` });
      if (change === "reposted") test.comments.push({ ...correction, id: 13 });
      await expect(test.read()).rejects.toThrow("history-unverified");
      expect(await test.append()).toMatchObject({ status: "UNKNOWN" });
      expect(test.posts()).toHaveLength(1);
    },
  );

  it.each(["base", "review", "files", "duplicate"])(
    "refuses unqualified approval or history: %s",
    async (bad) => {
      const test = await fixture();
      const native = test.originalNative;
      if (bad === "base") native.body = native.body.replace(scope.B, "a".repeat(40));
      if (bad === "review") native.state = "DISMISSED";
      if (bad === "files") test.files.pop();
      if (bad === "duplicate") test.controls.duplicateHistory = true;
      await expect(test.append()).rejects.toThrow();
      if (bad !== "files") await expect(test.read()).rejects.toThrow();
      expect(test.posts()).toHaveLength(0);
    },
  );
});
