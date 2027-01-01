import { expect, test } from "vitest";
import {
  parseManifest,
  manifestDigest,
  baselineDigest,
  parseAssessment,
} from "../../src/review-interface.js";
import { reconcileInterfaceAssessments } from "../../src/review-interface-scope.js";

const manifest = {
  version: 1,
  repository: "owner/repo",
  baseBranch: "main",
  surfaces: [
    {
      kind: "CLI",
      id: "spur example",
      before: ["old behavior"],
      after: ["new behavior"],
      constraints: ["no restart"],
    },
  ],
};
test("semantic sets canonicalize without implementation/head hashes", () => {
  const parsed = parseManifest(manifest);
  expect(manifestDigest(parsed)).toBe(
    manifestDigest(parseManifest({ ...manifest, unrelatedInternalCommit: "new head" })),
  );
  expect(baselineDigest(parsed)).toBe(
    baselineDigest(
      parseManifest({
        ...manifest,
        surfaces: [{ ...manifest.surfaces[0], after: ["other behavior"] }],
      }),
    ),
  );
  expect(manifestDigest(parsed)).not.toBe(
    manifestDigest(
      parseManifest({
        ...manifest,
        surfaces: [{ ...manifest.surfaces[0], after: ["other behavior"] }],
      }),
    ),
  );
  expect(baselineDigest(parsed)).not.toBe(
    baselineDigest(
      parseManifest({
        ...manifest,
        surfaces: [{ ...manifest.surfaces[0], before: ["changed baseline"] }],
      }),
    ),
  );
});
test("duplicate identities and unsupported assessment exemptions fail", () => {
  expect(() =>
    parseManifest({ ...manifest, surfaces: [...manifest.surfaces, ...manifest.surfaces] }),
  ).toThrow();
  expect(() => parseAssessment({ status: "N/A", manifest, dispositions: [] })).toThrow();
  expect(() =>
    parseAssessment({
      status: "required",
      manifest,
      dispositions: [{ path: "cli.ts", callers: [], surfaceIds: ["missing"], evidence: ["proof"] }],
    }),
  ).toThrow();
});

const required = parseAssessment({ status: "required", manifest, dispositions: [] });
const exempt = parseAssessment({
  status: "N/A",
  manifest: { ...manifest, surfaces: [] },
  dispositions: [],
});

test("required wins over N/A while unknown and incompatible bindings block", () => {
  expect(reconcileInterfaceAssessments(required, exempt)).toEqual({
    status: "required",
    manifest,
  });
  expect(reconcileInterfaceAssessments(exempt, required)).toEqual(
    reconcileInterfaceAssessments(required, exempt),
  );
  expect(reconcileInterfaceAssessments(exempt, exempt)).toEqual({ status: "N/A" });
  expect(reconcileInterfaceAssessments(required, { ...exempt, status: "unknown" })).toEqual({
    status: "unknown",
  });
  for (const wrong of [{ repository: "other/repo" }, { baseBranch: "release" }])
    expect(
      reconcileInterfaceAssessments(required, {
        ...exempt,
        manifest: { ...exempt.manifest, ...wrong },
      }),
    ).toEqual({ status: "unknown" });
});

test("required scope unions by kind and id without dropping overlapping facts", () => {
  const addedSurface = {
    kind: "config",
    id: "spur example",
    before: [],
    after: ["retry enabled"],
    constraints: [],
  };
  const overlap = parseAssessment({
    status: "required",
    manifest: {
      ...manifest,
      surfaces: [
        addedSurface,
        {
          kind: "CLI",
          id: "spur example",
          before: ["old behavior", "old default"],
          after: ["new default", "new behavior"],
          constraints: ["one attempt", "no restart", "exit code preserved"],
        },
      ],
    },
    dispositions: [],
  });
  const expected = {
    status: "required",
    manifest: {
      ...manifest,
      surfaces: [
        {
          kind: "CLI",
          id: "spur example",
          before: ["old behavior", "old default"],
          after: ["new behavior", "new default"],
          constraints: ["exit code preserved", "no restart", "one attempt"],
        },
        addedSurface,
      ],
    },
  };
  expect(reconcileInterfaceAssessments(required, overlap)).toEqual(expected);
  expect(reconcileInterfaceAssessments(overlap, required)).toEqual(expected);
});

test("opposite lane clauses still require consent when the full before and after sets match", () => {
  const reversed = parseAssessment({
    status: "required",
    manifest: {
      ...manifest,
      surfaces: [
        {
          kind: "CLI",
          id: "spur example",
          before: ["new behavior"],
          after: ["old behavior"],
          constraints: [],
        },
      ],
    },
    dispositions: [],
  });
  expect(reconcileInterfaceAssessments(required, reversed)).toEqual({
    status: "required",
    manifest: {
      ...manifest,
      surfaces: [
        {
          kind: "CLI",
          id: "spur example",
          before: ["new behavior", "old behavior"],
          after: ["new behavior", "old behavior"],
          constraints: ["no restart"],
        },
      ],
    },
  });
});
