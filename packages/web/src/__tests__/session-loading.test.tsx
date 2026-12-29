import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import Loading from "@/app/sessions/[id]/loading";
import { SessionLoading } from "@/components/SessionLoading";
import styles from "@/components/SessionHeader.module.css";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

describe("Session route loading", () => {
  it.each([
    ["", undefined, "/"],
    ["?project=%20web%20team%20", "web team", "/?project=web%20team"],
  ] as const)("uses the pending session layout for %s", (search, projectId, dashboard) => {
    window.history.replaceState(null, "", `/sessions/agent${search}`);
    const { rerender } = render(<Loading />);
    const main = screen.getByRole("main");
    expect(main).toHaveClass(styles.sessionPage, "min-[744px]:min-h-[calc(100dvh-1.5rem)]");
    const status = screen.getByRole("status");
    expect(status).toHaveAccessibleName("Loading session");
    // The agent controls reserve 44px for touch plus the bottom rule.
    const agentRow = status.getElementsByClassName("h-[45px]")[0];
    expect(agentRow).toHaveClass("px-3", "gap-1.5");
    expect(agentRow.children).toHaveLength(4);
    expect(agentRow.lastElementChild).toHaveClass("ml-auto", "w-11", "shrink-0");
    expect(screen.getByRole("link", { name: "Back to dashboard" })).toHaveAttribute(
      "href",
      dashboard,
    );
    expect(screen.queryByRole("button")).toBeNull();
    const pending = main.innerHTML;
    rerender(<SessionLoading projectId={projectId} />);
    expect(screen.getByRole("status").parentElement?.innerHTML).toEqual(pending);
  });
});
