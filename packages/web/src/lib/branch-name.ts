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
