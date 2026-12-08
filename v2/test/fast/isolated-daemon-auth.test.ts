import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";

const paths: string[] = [];
afterEach(() => {
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true });
});

function slice(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  expect(from).toBeGreaterThan(0);
  expect(to).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}

it("validates SPUR_ISOLATED_AUTH before any writer and passes --host-auth only for host", () => {
  const path = mkdtempSync(join(tmpdir(), "spur-test-isolated-auth-"));
  paths.push(path);
  const source = readFileSync(resolve("../scripts/spur-isolated-daemon.sh"), "utf8");
  const selector = slice(source, 'ISOLATED_AUTH="', "\nesac");
  const writerCall = slice(source, "WRITE_INSTANCE_ARGS=(", '"${WRITE_INSTANCE_ARGS[@]}"');
  const calls = join(path, "calls.json");
  const writer = join(path, "writer.cjs");
  writeFileSync(
    writer,
    `require('node:fs').writeFileSync(${JSON.stringify(calls)},JSON.stringify(process.argv.slice(2)));`,
  );
  const script = `set -euo pipefail\n${selector}\nNODE_BIN="$1"\nWRITE_INSTANCE_CONFIG_PATH="$2"\nUSER_CONFIG_PATH=/user.yaml\nCONFIG_DIR=/config\n${writerCall}\n`;
  const run = (value: string | undefined): string[] => {
    rmSync(calls, { force: true });
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (value === undefined) delete env["SPUR_ISOLATED_AUTH"];
    else env["SPUR_ISOLATED_AUTH"] = value;
    execFileSync("bash", ["-c", script, "fixture", process.execPath, writer], {
      env,
      stdio: "pipe",
    });
    return JSON.parse(readFileSync(calls, "utf8")) as string[];
  };
  const base = [
    "--user-config",
    "/user.yaml",
    "--base",
    "/config/config.yaml",
    "--output",
    "/config/config.yaml",
  ];
  expect(run(undefined)).toEqual(base);
  expect(run("local")).toEqual(base);
  expect(run("host")).toEqual([...base, "--host-auth"]);
  for (const value of ["", "HOST", "remote"]) {
    expect(() => run(value)).toThrow("SPUR_ISOLATED_AUTH must be local or host");
    expect(() => readFileSync(calls)).toThrow();
  }
});
