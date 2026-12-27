import type { ProjectBranchNamingConfig } from "./types.js";

export function normalizeBranchName(input: string): string {
  // Replace only what `git check-ref-format --branch` rejects; case and every
  // git-legal character stay. Repeats until stable, so the result is a fixed
  // point (idempotent). An empty result means no branch.
  let next = input;
  let previous: string;
  do {
    previous = next;
    next = next
      .trim()
      // eslint-disable-next-line no-control-regex -- git rejects control chars
      .replace(/(?:-*(?:[\x00-\x20\x7f~^:?*[\\]|@\{))+-*/g, "-")
      .replace(/\.{2,}/g, ".")
      .split("/")
      .map((segment) => segment.replace(/^\.+/, "").replace(/(\.lock)+$/, ""))
      .filter((segment) => segment.length > 0)
      .join("/")
      .replace(/^[-.]+/, "")
      .replace(/\.+$/, "");
  } while (next !== previous);
  return next === "@" || next === "HEAD" ? "" : next;
}

export function isPlausibleGitRef(token: string): boolean {
  if (!token) return false;
  if (/\s/.test(token)) return false;
  for (const ch of token) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return false;
  }
  if (/[~^:?*[\\]/.test(token)) return false;
  if (token.startsWith("/") || token.endsWith("/")) return false;
  if (token.includes("..")) return false;
  if (token.includes("@{")) return false;
  if (token.endsWith(".lock")) return false;
  return true;
}

export function compileBranchNamingRegex(regex: string, label: string): RegExp {
  try {
    return new RegExp(regex);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${label}.regex must be a valid JavaScript regular expression: ${message}`, {
      cause: error,
    });
  }
}

export function assertBranchNameMatches(
  branch: string,
  branchNaming: ProjectBranchNamingConfig | undefined,
  label: string,
): void {
  if (!branchNaming) return;
  if (!compileBranchNamingRegex(branchNaming.regex, "branchNaming").test(branch)) {
    throw new Error(`${label} "${branch}" must match ${branchNaming.regex}`);
  }
}

export function matchesBranchNaming(
  branch: string,
  branchNaming: ProjectBranchNamingConfig | undefined,
): boolean {
  if (!branchNaming) return true;
  return compileBranchNamingRegex(branchNaming.regex, "branchNaming").test(branch);
}
