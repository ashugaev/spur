import {
  parseManifest,
  type InterfaceAssessment,
  type InterfaceManifest,
  type InterfaceSurface,
} from "./review-interface.js";

export function reconcileInterfaceAssessments(
  code: InterfaceAssessment,
  browser: InterfaceAssessment,
): { status: "required"; manifest: InterfaceManifest } | { status: "N/A" | "unknown" } {
  const { repository, baseBranch } = code.manifest;
  if (
    code.status === "unknown" ||
    browser.status === "unknown" ||
    browser.manifest.repository !== repository ||
    browser.manifest.baseBranch !== baseBranch
  )
    return { status: "unknown" };
  if (code.status === "N/A" && browser.status === "N/A") return { status: "N/A" };

  const surfaces = new Map<string, InterfaceSurface>();
  for (const assessment of [code, browser]) {
    if (assessment.status !== "required") continue;
    for (const surface of assessment.manifest.surfaces) {
      const key = `${surface.kind}:${surface.id}`;
      const previous = surfaces.get(key);
      surfaces.set(
        key,
        previous
          ? {
              ...surface,
              before: [...previous.before, ...surface.before],
              after: [...previous.after, ...surface.after],
              constraints: [...previous.constraints, ...surface.constraints],
            }
          : surface,
      );
    }
  }

  // Break collation ties before applying the existing manifest ordering.
  const ordered = [...surfaces.keys()].sort().map((key) => surfaces.get(key));
  return {
    status: "required",
    manifest: parseManifest({ version: 1, repository, baseBranch, surfaces: ordered }),
  };
}
