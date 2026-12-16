import { spawn } from "node:child_process";

const results = await Promise.all(
  ["packages/web", "v2"].map(
    (directory) =>
      new Promise((resolve) => {
        // Inherit the wrapper's process group so its lease covers both suites.
        const child = spawn("pnpm", ["--dir", directory, "test"], { stdio: "inherit" });
        child.once("error", (error) => {
          console.error(error.message);
          resolve(1);
        });
        child.once("exit", (code) => resolve(code ?? 1));
      }),
  ),
);

process.exitCode = results.find((code) => code !== 0) ?? 0;
