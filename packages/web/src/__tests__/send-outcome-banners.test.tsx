import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PendingLaunchBanner } from "@/components/PendingLaunchBanner";
import { SubmitFailedBanner } from "@/components/SubmitFailedBanner";
import { isInputConfirmationUnknown } from "@/lib/send-outcome";

describe("send outcome uncertainty banners", () => {
  it("recognizes uncertain input while preserving an older failed notice", () => {
    expect(
      isInputConfirmationUnknown({
        submitUnconfirmedAt: "new",
        submitFailedMessage: { message: "older", at: "old" },
      }),
    ).toBe(true);
  });
  it("holds unknown native input without offering submit, replay or dismissal", () => {
    render(
      <>
        <PendingLaunchBanner sessionId="api-1" onSubmitted={vi.fn()} uncertain />
        <SubmitFailedBanner sessionId="api-1" message="once" onResolved={vi.fn()} uncertain />
      </>,
    );
    expect(screen.getByText(/Inspect the session/)).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("retains existing actions for a known typed hold", () => {
    render(
      <>
        <PendingLaunchBanner sessionId="api-1" onSubmitted={vi.fn()} />
        <SubmitFailedBanner sessionId="api-1" message="once" onResolved={vi.fn()} />
      </>,
    );
    expect(screen.getByRole("button", { name: "Submit prompt" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeEnabled();
  });
});
