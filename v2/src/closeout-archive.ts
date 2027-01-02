import { createHash, randomUUID } from "node:crypto";
import {
  type Dirent,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readlinkSync,
  type BigIntStats,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, matchesGlob, relative, sep } from "node:path";
import { braceExpand, Minimatch } from "minimatch";
import { AGENT_HISTORY_ARTIFACT_PREFIX } from "./agent-history-delta.js";
import type {
  CloseoutManifest,
  CloseoutManifestView,
  CloseoutRoot,
  ProjectConfig,
  SessionLink,
  SessionRecord,
} from "./types.js";

export const CLOSEOUT_ROOTS: readonly CloseoutRoot[] = ["artifacts", "work", "workspace"];
export const DEFAULT_CLOSEOUT_INCLUDE: readonly string[] = ["work:**", "artifacts:**"];
export const DEFAULT_CLOSEOUT_MAX_BYTES = 52428800;
export const CLOSEOUT_WALK_MAX_ENTRIES = 20000;

const MANIFEST_FILE = "manifest.json";
const FILES_DIR = "files";
const TMP_PREFIX = ".tmp-";
export const CLOSEOUT_VERSION = /^[1-9][0-9]*$/;
// Every character matchesGlob treats as syntax, extglob prefixes and alternation included.
const GLOB_MAGIC = /[*?[\]{}()!+@|]/;
const DEPENDENCY_DIR = "node_modules";
const DAY_MS = 86_400_000;

export class CloseoutCorruptError extends Error {
  readonly statusCode = 500;
  readonly code = "closeout_corrupt";
  constructor(
    readonly sessionId: string,
    message: string,
  ) {
    super(message);
  }
}

export function closeoutSettings(project: ProjectConfig | undefined): {
  enabled: boolean;
  include: readonly string[];
  maxBytes: number;
  retentionDays: number | null;
} {
  return {
    enabled: project?.closeout?.enabled ?? true,
    include: project?.closeout?.include ?? DEFAULT_CLOSEOUT_INCLUDE,
    maxBytes: project?.closeout?.maxBytes ?? DEFAULT_CLOSEOUT_MAX_BYTES,
    retentionDays: project?.closeout?.retentionDays ?? null,
  };
}

/** Explicit owner location, same contract as snapshotDirAt: never infer it from dir existence. */
export function closeoutDirAt(
  dataDir: string,
  session: Pick<SessionRecord, "id" | "project">,
  location: "live" | "archived",
): string {
  return location === "live"
    ? join(dataDir, "sessions", session.id, "closeout")
    : join(dataDir, "sessions-archive", session.project, session.id, "closeout");
}

export interface CloseoutWriteInput {
  /** The session's shard directory (sessions/<id>); the archive lands in its closeout/ child. */
  sessionDir: string;
  sessionId: string;
  project: string;
  completedAt: string;
  links: SessionLink[];
  snapshotVersion: number | null;
  headSha: string | null;
  /** Absolute root directories; null when the session has no such root. */
  roots: Record<CloseoutRoot, string | null>;
  include: readonly string[];
  maxBytes: number;
}

interface Candidate {
  root: CloseoutRoot;
  path: string;
  /** Pattern body, for the agent-history rule. */
  glob: string;
  index: number;
  implicit: boolean;
}

interface Pattern {
  root: CloseoutRoot;
  glob: string;
  base: string[];
  index: number;
  explicit: DependencySelection[];
  probed: Map<string, "ancestor" | "selected">;
}

function parsePattern(pattern: string, index: number): Pattern {
  const colon = pattern.indexOf(":");
  const glob = pattern.slice(colon + 1);
  return {
    root: pattern.slice(0, colon) as CloseoutRoot,
    glob,
    base: literalBase(glob.split("/")),
    index,
    explicit: dependencySelections(glob),
    probed: new Map(),
  };
}

function literalBase(segments: string[]): string[] {
  const base: string[] = [];
  for (const segment of segments) {
    if (GLOB_MAGIC.test(segment)) break;
    base.push(segment);
  }
  return base;
}

interface DependencySelection {
  prefix: string;
  suffix: string[];
  directories: Minimatch;
  files: string;
}

interface NamedExtglob {
  start: number;
  end: number;
  pattern: string;
}

interface ExtglobGroup {
  parent: ExtglobGroup | null;
  start: number;
  armStart: number;
  namedLiteral: boolean;
  namedGroups: NamedExtglob[];
  namedArms: string[];
}

function collectNamedArms(segment: string, group: ExtglobGroup, end: number): void {
  if (group.namedLiteral) {
    group.namedArms.push(segment.slice(group.armStart, end));
  }
  for (const named of group.namedGroups) {
    group.namedArms.push(
      segment.slice(group.armStart, named.start) + named.pattern + segment.slice(named.end, end),
    );
  }
}

function namesDependencyDirectory(segment: string): boolean {
  if (segment === DEPENDENCY_DIR) return true;
  if (!segment.includes(DEPENDENCY_DIR) || !matchesGlob(DEPENDENCY_DIR, segment)) return false;

  const root: ExtglobGroup = {
    parent: null,
    start: 0,
    armStart: 0,
    namedLiteral: false,
    namedGroups: [],
    namedArms: [],
  };
  let group = root;
  // Consume escapes and character classes whole so their delimiters cannot split an arm.
  const tokens = new RegExp(
    String.raw`\\[\s\S]|\[[!^]?\]?(?:\\[\s\S]|\[:[a-z]+:\]|[^\\\]])*\]|[?*+@!]\(|[|)]|${DEPENDENCY_DIR}`,
    "g",
  );
  for (const { 0: token, index } of segment.matchAll(tokens)) {
    if (token === DEPENDENCY_DIR) {
      group.namedLiteral = true;
    } else if (token[1] === "(" && "?*+@!".includes(token[0] ?? "")) {
      group = {
        parent: group,
        start: index,
        armStart: index + 2,
        namedLiteral: false,
        namedGroups: [],
        namedArms: [],
      };
    } else if (token === "|" && group.parent) {
      collectNamedArms(segment, group, index);
      group.armStart = index + 1;
      group.namedLiteral = false;
      group.namedGroups = [];
    } else if (token === ")" && group.parent) {
      const { parent, start, namedArms } = group;
      if (segment[start] !== "!") {
        collectNamedArms(segment, group, index);
        for (const arm of namedArms) {
          // The named arm must consume the directory, even in an optional or repeated group.
          parent.namedGroups.push({ start, end: index + 1, pattern: `@(${arm})` });
        }
      }
      group = parent;
    }
  }
  collectNamedArms(segment, root, segment.length);
  return root.namedArms.some((pattern) => matchesGlob(DEPENDENCY_DIR, pattern));
}

function dependencySelections(glob: string): DependencySelection[] {
  if (!glob.includes(DEPENDENCY_DIR)) return [];
  const selections: DependencySelection[] = [];
  for (const alternative of braceExpand(glob)) {
    const parts = alternative.split("/");
    // A terminal file wildcard cannot grant priority to a directory of the same name.
    const dirs = parts.at(-1) === "**" ? parts : parts.slice(0, -1);
    for (const [index, part] of dirs.entries()) {
      if (!namesDependencyDirectory(part)) continue;
      // Force this occurrence so a sibling extglob alternative cannot grant priority.
      const named = parts.slice();
      named[index] = DEPENDENCY_DIR;
      const prefix = named.slice(0, index + 1);
      const suffix = literalBase(prefix.slice().reverse()).reverse();
      selections.push({
        prefix: prefix.join("/"),
        suffix,
        directories: new Minimatch(named.slice(0, dirs.length).join("/"), {
          nonegate: true,
          nocomment: true,
        }),
        files: named.join("/"),
      });
    }
  }
  return selections;
}

function archiveOrder(a: Candidate, b: Candidate): number {
  if (a.implicit !== b.implicit) return a.implicit ? 1 : -1;
  if (a.index !== b.index) return a.index - b.index;
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

function entryKind(entry: Dirent, fullPath: string): "file" | "directory" | "other" | "unknown" {
  if (entry.isFile()) return "file";
  if (entry.isDirectory()) return "directory";
  if (entry.isSymbolicLink()) return "other";
  try {
    const stat = lstatSync(fullPath);
    if (stat.isFile()) return "file";
    if (stat.isDirectory()) return "directory";
    return "other";
  } catch {
    return "unknown";
  }
}

// bigint stats: inode numbers above 2^53 must not round to equal as numbers.
function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

// A root that is itself a symlink is missing: only its ancestors may be links (home dirs).
function realRoot(root: string | null): string | null {
  if (root === null) return null;
  try {
    const before = lstatSync(root, { bigint: true });
    if (!before.isDirectory()) return null;
    const real = realpathSync(root);
    // Bind identity: the canonical dir must be the one lstat saw, not a swapped-in target.
    const after = lstatSync(real, { bigint: true });
    return after.isDirectory() && sameFile(after, before) ? real : null;
  } catch {
    return null;
  }
}

/**
 * A root nested in another root (work inside artifacts) resolves only through the parent's
 * validated real path, so a symlinked parent never lends its target to the child.
 */
function nestedRoot(
  parentRaw: string | null,
  parentReal: string | null,
  child: string | null,
): string | null {
  if (child === null) return null;
  if (parentRaw === null || !child.startsWith(parentRaw + sep)) return realRoot(child);
  if (parentReal === null) return null;
  const segments = relative(parentRaw, child).split(sep);
  const path = join(parentReal, ...segments);
  try {
    let last: BigIntStats | undefined;
    for (let depth = 1; depth <= segments.length; depth += 1) {
      last = lstatSync(join(parentReal, ...segments.slice(0, depth)), { bigint: true });
      if (last.isSymbolicLink() || !last.isDirectory()) return null;
    }
    const after = lstatSync(realpathSync(path), { bigint: true });
    if (!last || !sameFile(after, last)) return null;
  } catch {
    return null;
  }
  return path;
}

type WalkPhase = "direct" | "possible" | "implicit";

interface ArchiveWalk {
  sessionId: string;
  roots: Record<CloseoutRoot, string | null>;
  direct: Pattern[];
  selected: Pattern[];
  possible: Pattern[];
  implicit: Pattern[];
  left: number;
  unreadable: CloseoutManifest["skipped"];
  found: Candidate[];
}

function searches(walk: ArchiveWalk): Pattern[] {
  return walk.selected.concat(walk.possible);
}

function directoryFit(
  entries: Dirent[],
  path: string[],
  pattern: Pattern,
  left: number,
): "fits" | "exact" | "over" {
  if (entries.length < left) return "fits";
  if (!pattern.probed.size) return entries.length === left ? "exact" : "over";
  const prefix = path.length ? path.join("/") + "/" : "";
  for (const entry of entries) {
    if (!pattern.probed.has(prefix + entry.name) && --left < 0) return "over";
  }
  return left === 0 ? "exact" : "fits";
}

function collectCandidates(
  pattern: Pattern,
  walk: ArchiveWalk,
  phase: WalkPhase,
  { probeFrom, reserve, next = 0 }: { probeFrom?: number; reserve?: number; next?: number } = {},
): "examined" | undefined {
  const { root, glob, base, explicit, index } = pattern;
  const rootDir = walk.roots[root];
  if (rootDir === null) return;
  const consider = (segments: string[], explicitOnly = false): boolean => {
    const path = segments.join("/");
    if (!matchesGlob(path, glob)) return false;
    // A deferred walk can still discover an explicitly selected file through a globstar.
    const implicit =
      segments.slice(0, -1).includes(DEPENDENCY_DIR) &&
      !explicit.some(({ files }) => matchesGlob(path, files));
    const candidate = { root, path, glob, index, implicit };
    if ((explicitOnly && implicit) || isForeignOrExcludedCapture(candidate, walk.sessionId)) {
      return false;
    }
    walk.found.push(candidate);
    return true;
  };
  // lstat every base segment: a symlink anywhere on the literal path ends the pattern.
  const baseKind = ((): "file" | "directory" | "other" => {
    for (let depth = 1; depth <= base.length; depth += 1) {
      try {
        const stat = lstatSync(join(rootDir, ...base.slice(0, depth)));
        if (stat.isSymbolicLink()) return "other";
        if (probeFrom !== undefined && depth > probeFrom) {
          if (!stat.isDirectory()) return "other";
          const path = base.slice(0, depth).join("/");
          const seen = pattern.probed.get(path);
          if (seen === "selected") return "other";
          if (!seen && --walk.left < 0) return "other";
          pattern.probed.set(path, depth === base.length ? "selected" : "ancestor");
        }
        if (depth === base.length)
          return stat.isFile() ? "file" : stat.isDirectory() ? "directory" : "other";
        if (!stat.isDirectory()) return "other";
      } catch {
        return "other";
      }
    }
    return "directory";
  })();
  if (baseKind === "file") {
    consider(base);
    return;
  }
  if (baseKind !== "directory") return;
  if (probeFrom !== undefined) {
    walk.selected.push(pattern);
    return;
  }
  const stack: string[][] = [base];
  while (stack.length > 0) {
    if (reserve !== undefined && walk.left <= reserve) return;
    const dirSegments = stack.pop() as string[];
    let entries: Dirent[];
    try {
      entries = readdirSync(join(rootDir, ...dirSegments), { withFileTypes: true });
    } catch {
      continue;
    }
    // If this directory would consume the last entry, earlier selections still get a turn.
    const fit =
      phase !== "implicit" && reserve === undefined && walk.left > 0
        ? directoryFit(entries, dirSegments, pattern, walk.left)
        : "fits";
    if (fit !== "fits") {
      const before = walk.left;
      // Only a named selection from an earlier include can claim the last entry.
      const reserved = before === 1 ? 0 : Math.ceil(before / 2);
      const queue = before === 1 ? walk.selected : searches(walk);
      for (const [i, pending] of queue.entries()) {
        if (i < next || (before === 1 && pending.index >= index)) continue;
        if (walk.left <= reserved) break;
        const share = Math.ceil((walk.left - reserved) / (queue.length - i));
        const result = collectCandidates(pending, walk, "possible", { reserve: walk.left - share });
        if (result === "examined") break;
      }
      // Only reorder an exact fit that actually lost capacity. Its entries are bounded by
      // the walk limit, including any previously charged probe paths.
      if (fit === "exact" && walk.left < before) {
        const matches: Dirent[] = [];
        const rest: Dirent[] = [];
        for (const entry of entries) {
          const selected =
            entry.isFile() && matchesGlob([...dirSegments, entry.name].join("/"), glob);
          (selected ? matches : rest).push(entry);
        }
        entries = matches.concat(rest);
      }
    }
    for (const entry of entries) {
      if (reserve !== undefined && walk.left <= reserve) return;
      const segments = [...dirSegments, entry.name];
      // Resume through intermediate directories to retain sibling matches. Count each edge once.
      const seen = pattern.probed.size ? pattern.probed.get(segments.join("/")) : undefined;
      if (seen === "selected") continue;
      // A zero reserve offers one entry. An unmatched search leaves it for the direct walk.
      if (!seen && reserve === 0) {
        if (entry.isFile() && consider(segments, true)) walk.left -= 1;
        return "examined";
      }
      if (!seen && --walk.left < 0) return;
      const kind = entryKind(entry, join(rootDir, ...segments));
      if (kind === "file") {
        consider(segments);
      } else if (kind === "directory") {
        if (entry.name.startsWith(".")) continue;
        const dependency = segments.indexOf(DEPENDENCY_DIR);
        if (phase !== "implicit" && dependency !== -1) {
          const path = segments.join("/");
          const reachable = explicit.filter(({ directories }) => directories.match(path, true));
          if (!reachable.length) {
            walk.implicit.push({ ...pattern, base: segments });
            continue;
          }
          // A wildcard ancestor may lead to a named tree, or have no matching child at all.
          if (phase === "direct") {
            const tree = segments.slice(0, dependency + 1).join("/");
            if (!reachable.some(({ prefix }) => matchesGlob(tree, prefix))) {
              // Check a concrete suffix before spending the walk budget searching wildcard paths.
              for (const { prefix, suffix } of reachable) {
                if (suffix.some((part) => !part || part.startsWith(".") || part.includes("\\"))) {
                  continue;
                }
                const target = [...segments, ...suffix];
                if (!matchesGlob(target.join("/"), prefix)) continue;
                const probe = { ...pattern, base: target };
                collectCandidates(probe, walk, "possible", { probeFrom: segments.length });
                if (walk.left < 0) return;
              }
              walk.possible.push({ ...pattern, base: segments });
              continue;
            }
            if (dependency >= base.length) {
              walk.selected.push({ ...pattern, base: segments });
              continue;
            }
          }
        }
        stack.push(segments);
      } else if (kind === "unknown") {
        walk.unreadable.push({ root, path: segments.join("/"), bytes: 0, reason: "unreadable" });
      }
    }
  }
}

function isForeignOrExcludedCapture(candidate: Candidate, sessionId: string): boolean {
  if (candidate.root !== "artifacts" || candidate.path.includes("/")) return false;
  if (!candidate.path.startsWith(AGENT_HISTORY_ARTIFACT_PREFIX)) return false;
  return !(
    candidate.glob.startsWith(AGENT_HISTORY_ARTIFACT_PREFIX) &&
    candidate.path.startsWith(`${AGENT_HISTORY_ARTIFACT_PREFIX}${sessionId}-`)
  );
}

type BoundedRead =
  | { kind: "ok"; data: Buffer }
  | { kind: "skip"; reason: "max_bytes" | "unreadable" | "changed" | "unverified"; bytes: number };

const READ_CHUNK_BYTES = 65536;

/**
 * "ok" when the opened fd is the file at `source` (a canonical path, so no ancestor was swapped),
 * "changed" when it is elsewhere, "unverified" when the platform cannot say (no /proc).
 */
function verifyFd(fd: number, source: string): "ok" | "changed" | "unverified" {
  if (process.platform !== "linux") return "unverified";
  try {
    return readlinkSync(`/proc/self/fd/${fd}`) === source ? "ok" : "changed";
  } catch {
    return "unverified";
  }
}

/**
 * Opens without blocking (a FIFO would hang the daemon) or following the leaf, checks the fd
 * is the file at `source`, and reads at most budget + 1 bytes.
 */
function readBounded(source: string, budget: number): BoundedRead {
  const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { kind: "skip", reason: "unreadable", bytes: stat.size };
    const verdict = verifyFd(fd, source);
    if (verdict !== "ok") return { kind: "skip", reason: verdict, bytes: stat.size };
    if (stat.size > budget) return { kind: "skip", reason: "max_bytes", bytes: stat.size };
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= budget) {
      const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, budget + 1 - total));
      const got = readSync(fd, chunk, 0, chunk.length, null);
      if (got === 0) break;
      chunks.push(chunk.subarray(0, got));
      total += got;
    }
    if (total > budget)
      return { kind: "skip", reason: "max_bytes", bytes: Math.max(total, stat.size) };
    return { kind: "ok", data: Buffer.concat(chunks, total) };
  } finally {
    closeSync(fd);
  }
}

function fileSizeHint(fullPath: string): number {
  try {
    return lstatSync(fullPath).size;
  } catch {
    return 0;
  }
}

/** Ascending archive versions under sessions/<id>/closeout/; empty when none. */
export function listCloseoutVersions(dir: string): number[] {
  try {
    return readdirSync(dir)
      .filter((name) => CLOSEOUT_VERSION.test(name))
      .map(Number)
      .sort((a, b) => a - b);
  } catch {
    return [];
  }
}

function removeStaleTemps(closeoutDir: string): string | null {
  let failure: string | null = null;
  let names: string[];
  try {
    names = readdirSync(closeoutDir);
  } catch {
    return null;
  }
  for (const name of names) {
    if (!name.startsWith(TMP_PREFIX)) continue;
    try {
      rmSync(join(closeoutDir, name), { recursive: true, force: true });
    } catch (error) {
      failure = `Stale temp removal failed for ${name}: ${errorText(error)}`;
    }
  }
  return failure;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Copies the selected session files into sessions/<id>/closeout/<n>/ (n = latest + 1) and
 * returns the manifest. Build problems land in manifest.error and the manifest is still written;
 * only a failure to write the manifest or move the archive into place throws. Never writes a
 * top-level .json file into the shard directory (listSessions parses those as records).
 */
export function writeCloseoutArchive(input: CloseoutWriteInput): CloseoutManifest {
  const closeoutDir = join(input.sessionDir, "closeout");
  mkdirSync(closeoutDir, { recursive: true });
  const manifest: CloseoutManifest = {
    version: (listCloseoutVersions(closeoutDir).at(-1) ?? 0) + 1,
    sessionId: input.sessionId,
    project: input.project,
    completedAt: input.completedAt,
    links: input.links,
    snapshotVersion: input.snapshotVersion,
    headSha: input.headSha,
    files: [],
    skipped: [],
    missingRoots: [],
  };
  const problems: string[] = [];
  const staleFailure = removeStaleTemps(closeoutDir);
  if (staleFailure) problems.push(staleFailure);
  const tmpDir = join(closeoutDir, `${TMP_PREFIX}${randomUUID()}`);
  mkdirSync(join(tmpDir, FILES_DIR), { recursive: true });
  try {
    buildArchive(input, manifest, tmpDir, problems);
  } catch (error) {
    problems.push(errorText(error));
  }
  if (problems.length > 0) manifest.error = problems.join("; ");
  try {
    writeFileSync(join(tmpDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
    renameSync(tmpDir, join(closeoutDir, String(manifest.version)));
  } catch (error) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw error;
  }
  return manifest;
}

function buildArchive(
  input: CloseoutWriteInput,
  manifest: CloseoutManifest,
  tmpDir: string,
  problems: string[],
): void {
  const roots = {} as Record<CloseoutRoot, string | null>;
  roots.artifacts = realRoot(input.roots.artifacts);
  roots.work = nestedRoot(input.roots.artifacts, roots.artifacts, input.roots.work);
  roots.workspace = realRoot(input.roots.workspace);
  const patterns = input.include.map(parsePattern);
  const named = new Set(patterns.map((pattern) => pattern.root));
  manifest.missingRoots = CLOSEOUT_ROOTS.filter((root) => named.has(root) && roots[root] === null);

  const walk: ArchiveWalk = {
    sessionId: input.sessionId,
    roots,
    direct: patterns,
    selected: [],
    possible: [],
    implicit: [],
    left: CLOSEOUT_WALK_MAX_ENTRIES,
    unreadable: manifest.skipped,
    found: [],
  };
  passes: for (const phase of ["direct", "possible", "implicit"] as const) {
    const queue = phase === "possible" ? searches(walk) : walk[phase];
    for (const [i, pattern] of queue.entries()) {
      collectCandidates(pattern, walk, phase, { next: phase === "possible" ? i + 1 : 0 });
      if (walk.left < 0) {
        problems.push(`Walk stopped after ${CLOSEOUT_WALK_MAX_ENTRIES} entries`);
        break passes;
      }
    }
  }

  // Deduplicate after sorting so the highest-priority selection owns each file.
  const seen = new Set<string>();
  let remaining = input.maxBytes;
  for (const candidate of walk.found.sort(archiveOrder)) {
    const key = `${candidate.root}\u0000${candidate.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const rootDir = roots[candidate.root] as string;
    const source = join(rootDir, ...candidate.path.split("/"));
    let read: BoundedRead;
    try {
      read = readBounded(source, remaining);
    } catch {
      read = { kind: "skip", reason: "unreadable", bytes: fileSizeHint(source) };
    }
    if (read.kind === "skip") {
      manifest.skipped.push({
        root: candidate.root,
        path: candidate.path,
        bytes: read.bytes,
        reason: read.reason,
      });
      continue;
    }
    const target = join(tmpDir, FILES_DIR, candidate.root, ...candidate.path.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, read.data);
    remaining -= read.data.length;
    manifest.files.push({
      root: candidate.root,
      path: candidate.path,
      bytes: read.data.length,
      sha256: createHash("sha256").update(read.data).digest("hex"),
    });
  }
}

function isManifest(value: unknown, sessionId: string): value is CloseoutManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.version === "number" &&
    v.sessionId === sessionId &&
    typeof v.project === "string" &&
    typeof v.completedAt === "string" &&
    Array.isArray(v.links) &&
    Array.isArray(v.files) &&
    Array.isArray(v.skipped) &&
    Array.isArray(v.missingRoots)
  );
}

/**
 * Latest manifest, or the given version's, with every version listed. Null when the session has
 * no archive or no such version; CloseoutCorruptError when manifest.json is unusable.
 */
export function readCloseoutManifest(
  dir: string,
  sessionId: string,
  version?: number,
): CloseoutManifestView | null {
  const versions = listCloseoutVersions(dir);
  const selected = version ?? versions.at(-1);
  if (selected === undefined || !versions.includes(selected)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(dir, String(selected), MANIFEST_FILE), "utf8"));
  } catch {
    throw new CloseoutCorruptError(sessionId, "Closeout manifest is missing or invalid JSON");
  }
  if (!isManifest(parsed, sessionId) || parsed.version !== selected) {
    throw new CloseoutCorruptError(sessionId, "Closeout manifest has an unexpected shape");
  }
  return { ...parsed, versions };
}

/**
 * Resolves "<root>/<path>" to a regular file under closeout/<version>/files/<root>, or null
 * (version defaults to the latest). The caller has already rejected empty, ".", ".." and
 * backslash segments.
 */
export function resolveCloseoutFile(
  dir: string,
  rootAndPath: string,
  version?: number,
): { path: string; size: number; name: string } | null {
  const segments = rootAndPath.split("/");
  const root = segments[0] as CloseoutRoot;
  if (segments.length < 2 || !CLOSEOUT_ROOTS.includes(root)) return null;
  const selected = version ?? listCloseoutVersions(dir).at(-1);
  if (selected === undefined) return null;
  try {
    const rootDir = realpathSync(join(dir, String(selected), FILES_DIR, root));
    const target = realpathSync(join(rootDir, ...segments.slice(1)));
    if (!target.startsWith(rootDir + sep)) return null;
    const stat = lstatSync(target);
    if (!stat.isFile()) return null;
    return { path: target, size: stat.size, name: segments[segments.length - 1] as string };
  } catch {
    return null;
  }
}

/**
 * Per version: deletes files/ and stamps expiredAt once its completedAt + retentionDays has
 * passed. Returns how many versions expired.
 */
export function expireCloseout(
  dir: string,
  sessionId: string,
  retentionDays: number,
  now: number,
): number {
  let expired = 0;
  for (const version of listCloseoutVersions(dir)) {
    const manifest = readCloseoutManifest(dir, sessionId, version);
    if (!manifest || manifest.expiredAt) continue;
    if (Date.parse(manifest.completedAt) + retentionDays * DAY_MS > now) continue;
    const versionDir = join(dir, String(version));
    rmSync(join(versionDir, FILES_DIR), { recursive: true, force: true });
    const { versions: _versions, ...stored } = manifest;
    const next: CloseoutManifest = { ...stored, expiredAt: new Date(now).toISOString() };
    const tmp = join(versionDir, `${MANIFEST_FILE}.tmp-${randomUUID()}`);
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
    renameSync(tmp, join(versionDir, MANIFEST_FILE));
    expired += 1;
  }
  return expired;
}
