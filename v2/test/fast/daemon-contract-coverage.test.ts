import { describe, expect, it } from "vitest";
import { contractFingerprints } from "../helpers/daemon-contract-coverage.js";
import { createTempDir } from "../helpers/common.js";

describe("contract declaration fingerprints", () => {
  it("ignores bodies, comments, formatting and private state", async () => {
    const root = await createTempDir("contract-declarations");
    const baseline = `export class Service {
      private value = 1;
      #hidden = 2;
      read(): number { return this.value + this.#hidden; }
    }`;
    const changed = `// implementation only
      import { internal } from "./internal.js";
      export class Service {
        private renamed = internal();
        #different = 5;
        private extra(): string { return "private"; }
        read(): number { return this.renamed + this.#different; }
      }`;
    const before = contractFingerprints(root, ["entry.ts"], { "entry.ts": baseline });
    const after = contractFingerprints(root, ["entry.ts"], {
      "entry.ts": changed,
      "internal.ts": "export function internal() { return 8; }",
    });
    expect(after).toEqual(before);
  });

  it.each([
    [
      "field type",
      "export interface Request { value: string }",
      "export interface Request { value: number }",
    ],
    [
      "requiredness",
      "export interface Request { value?: string }",
      "export interface Request { value: string }",
    ],
    [
      "nested DTO",
      "interface Nested { value: string }; export interface Request { nested: Nested }",
      "interface Nested { value: number }; export interface Request { nested: Nested }",
    ],
    [
      "inferred return",
      "export function read() { return { value: 1 }; }",
      "export function read() { return { value: 'changed' }; }",
    ],
    [
      "unchecked indexed return",
      "export function read(values: string[]) { return values[0]; }",
      "export function read(values: string[]) { return values[0]!; }",
    ],
    [
      "public method",
      "export class Service { read(): string { return ''; } }",
      "export class Service { read(): number { return 1; } }",
    ],
    [
      "constructor accessibility",
      "export class Service {}",
      "export class Service { private constructor() {} }",
    ],
  ])("requires review of %s changes", async (_name, before, after) => {
    const root = await createTempDir("contract-surface-change");
    expect(contractFingerprints(root, ["entry.ts"], { "entry.ts": after })).not.toEqual(
      contractFingerprints(root, ["entry.ts"], { "entry.ts": before }),
    );
  });

  it("follows imported, re-exported and import-type DTOs across cycles", async () => {
    const root = await createTempDir("contract-providers");
    const sources = {
      "entry.ts": `import type { Nested } from "./provider.js";
        export interface Request { nested: Nested }
        export type { Extra } from "./extra.js";
        export type Imported = import("./imported.js").Imported;`,
      "provider.ts": `import type { Request } from "./entry.js";
        export interface Nested { value: string; parent?: Request }`,
      "extra.ts": "export interface Extra { value: string }",
      "imported.ts": "export interface Imported { value: string }",
    };
    const baseline = contractFingerprints(root, ["entry.ts"], sources);
    expect(contractFingerprints(root, ["entry.ts"], sources)).toEqual(baseline);
    for (const name of ["provider.ts", "extra.ts", "imported.ts"] as const) {
      expect(
        contractFingerprints(root, ["entry.ts"], {
          ...sources,
          [name]: sources[name].replace("value: string", "value: number"),
        }),
        name,
      ).not.toEqual(baseline);
    }
  });

  it("fails on invalid source, unavailable providers and declaration emit errors", async () => {
    const root = await createTempDir("contract-invalid");
    expect(() =>
      contractFingerprints(root, ["entry.ts"], {
        "entry.ts": "export interface Request { value: }",
      }),
    ).toThrow("syntactically invalid");
    expect(() =>
      contractFingerprints(root, ["entry.ts"], {
        "entry.ts": 'export type Request = import("./missing.js").Request;',
      }),
    ).toThrow("Unresolved local contract provider");
    expect(() =>
      contractFingerprints(root, ["entry.ts"], {
        "entry.ts": "export const Service = class { private value = 1; };",
      }),
    ).toThrow("Cannot emit contract declaration");
  });
});
