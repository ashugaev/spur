import { NextResponse } from "next/server";
import { spurJsonInit, spurRequestJson } from "@/lib/spur-daemon";
import { spurErrorResponse } from "@/lib/spur-error-response";
import type { AuthAccountSummary, AuthAccountsResponse } from "@/lib/types";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const project = searchParams.get("project");
    const path =
      searchParams.get("includeHost") === "true" && project
        ? `/auth-accounts?includeHost=true&project=${encodeURIComponent(project)}`
        : "/auth-accounts";
    return NextResponse.json(await spurRequestJson<AuthAccountsResponse>(path));
  } catch (error) {
    return spurErrorResponse(error, "Failed to list authorization accounts");
  }
}

export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => ({}))) as { provider?: unknown };
    const result = await spurRequestJson<{ account: AuthAccountSummary }>(
      "/auth-accounts",
      spurJsonInit("POST", { provider: body.provider }),
    );
    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    return spurErrorResponse(error, "Failed to add authorization account");
  }
}
