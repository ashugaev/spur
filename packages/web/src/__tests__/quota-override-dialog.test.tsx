import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { QuotaOverrideDialog } from "@/components/QuotaOverrideDialog";
import type { QuotaBlockedPayload } from "@/lib/types";

const cooldown: QuotaBlockedPayload = {
  code: "account_cooldown",
  error: "no account is ready outside the shared cooldown",
  provider: "claude",
  cooldownUntil: new Date(2026, 11, 1, 19, 41).toISOString(),
};
const limited: QuotaBlockedPayload = {
  code: "session_rate_limited",
  error: "Session api-1 is rate limited",
  sessionId: "api-1",
  resetAt: null,
};

describe("QuotaOverrideDialog", () => {
  it("shows the message, the cooldown end and the verb button", () => {
    const onConfirm = vi.fn();
    render(
      <QuotaOverrideDialog
        onCancel={vi.fn()}
        onConfirm={onConfirm}
        payload={cooldown}
        verb="Restore"
      />,
    );
    expect(screen.getByRole("dialog")).toHaveTextContent("Usage limit");
    // Stacks above SpawnModal (z-[60]) so Respawn anyway is clickable over the respawn modal.
    expect(screen.getByRole("dialog").parentElement!.className).toContain("z-[70]");
    expect(screen.getByText(cooldown.error)).toBeInTheDocument();
    expect(screen.getByText("until 19:41")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Restore anyway" }));
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it("omits the until line without a reset and cancels without confirming", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(
      <QuotaOverrideDialog
        onCancel={onCancel}
        onConfirm={onConfirm}
        payload={limited}
        verb="Send"
      />,
    );
    expect(screen.queryByText(/^until /)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss usage limit dialog" }));
    expect(onCancel).toHaveBeenCalledTimes(2);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("disables every control while busy", () => {
    render(
      <QuotaOverrideDialog
        busy
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
        payload={limited}
        verb="Send"
      />,
    );
    for (const button of screen.getAllByRole("button")) expect(button).toBeDisabled();
  });
});
