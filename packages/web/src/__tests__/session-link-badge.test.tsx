import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionLinkBadge } from "@/components/SessionLinkBadge.js";
import type * as LinkIconsModule from "@/lib/link-icons.js";
import type { PrInfo } from "@/lib/pr-status-shape.js";

const usePrInfoMock = vi.fn();

vi.mock("@/lib/link-icons.js", async () => {
  const actual = await vi.importActual<typeof LinkIconsModule>("@/lib/link-icons.js");
  return {
    ...actual,
    usePrInfo: (...args: Parameters<typeof usePrInfoMock>) => usePrInfoMock(...args),
  };
});

// The reviewer trigger group and the person icon share the summary label.
function personByLabel(label: RegExp): HTMLElement {
  const person = screen.getAllByLabelText(label).find((el) => el.hasAttribute("data-pr-reviewers"));
  if (!person) throw new Error(`no reviewer icon labelled ${label}`);
  return person;
}

describe("SessionLinkBadge", () => {
  const info: PrInfo = {
    state: "open",
    reviewDecision: "approved",
    ciStatus: "success",
    canMerge: true,
    mergeConflict: false,
    totalThreads: 0,
    unresolvedThreads: 0,
    reviewers: { approved: ["alice", "bob"], changesRequested: ["carol"] },
    reviewRequirement: "required",
  };

  it("renders status inside an existing action without another link or popover", () => {
    render(
      <button type="button">
        <SessionLinkBadge
          displayOnly
          link={{ label: "pr", url: "https://github.com/org/repo/pull/101" }}
          prInfo={info}
        />
      </button>,
    );
    expect(screen.getByText("#101")).toBeVisible();
    expect(screen.getByLabelText("Approved")).toBeInTheDocument();
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("group")).toBeNull();
  });

  it("shows one red person with approval count and both name groups, preserving the old composite", () => {
    const { container } = render(
      <SessionLinkBadge
        link={{ label: "pr", url: "https://github.com/org/repo/pull/101" }}
        prInfo={info}
      />,
    );
    const people = container.querySelectorAll("[data-pr-reviewers]");
    expect(people).toHaveLength(1);
    expect(people[0]).toHaveTextContent("2");
    expect(people[0]).toHaveClass("text-[var(--color-status-error)]");
    expect(people[0]).toHaveAttribute(
      "aria-label",
      "Changes requested\nApprovals: 2 · @alice, @bob\nChanges requested: 1 · @carol",
    );
    expect(people[0]).not.toHaveAttribute("title");
    expect(people[0]?.closest("[title]")).toBeNull();
    expect(screen.getByLabelText("Approved")).toBeInTheDocument();
    expect(
      container.querySelector("[data-pr-review-decision='approved'] svg")?.querySelectorAll("path"),
    ).toHaveLength(4);
    expect(screen.getByTitle(/CI passing/)).toHaveAttribute("title", "CI passing\nReview approved");
  });

  it("explains required review without inventing a deficit or changing the CI mark", () => {
    render(
      <SessionLinkBadge
        link={{ label: "pr", url: "https://github.com/org/repo/pull/102" }}
        prInfo={{
          ...info,
          reviewDecision: "review_required",
          reviewers: { approved: ["alice"], changesRequested: [] },
        }}
      />,
    );
    expect(screen.getByTitle(/GitHub requires review/)).toHaveAttribute(
      "title",
      "CI passing\nGitHub requires review",
    );
    expect(screen.getByLabelText("CI passing")).toBeInTheDocument();
    const person = personByLabel(/Approvals: 1/);
    expect(person).toHaveTextContent("1");
    expect(person).toHaveClass("text-[var(--color-status-attention)]");
    expect(person).toHaveAttribute(
      "aria-label",
      "Review required\nApprovals: 1 · @alice\nChanges requested: 0",
    );
  });

  const emptyReviewers = [null, { approved: [], changesRequested: [], pending: [] }] as const;
  const populatedReviewers = [
    { approved: ["alice"], changesRequested: [] },
    { approved: [], changesRequested: ["carol"] },
    { approved: [], changesRequested: [], pending: [{ name: "core", team: true }] },
  ] as const;
  const optionalRequirements = ["none", "unavailable", undefined] as const;

  it.each(optionalRequirements.flatMap((r) => emptyReviewers.map((rv) => [r, rv] as const)))(
    "hides the reviewer badge without reviews or requests (%s, %j)",
    (reviewRequirement, reviewers) => {
      const { container } = render(
        <SessionLinkBadge
          link={{ label: "pr", url: "https://github.com/org/repo/pull/103" }}
          prInfo={{ ...info, reviewRequirement, reviewers: reviewers ? { ...reviewers } : null }}
        />,
      );
      expect(container.querySelector("[data-pr-reviewers]")).toBeNull();
    },
  );

  it.each(optionalRequirements.flatMap((r) => populatedReviewers.map((rv) => [r, rv] as const)))(
    "shows the reviewer badge for any review or request (%s, %j)",
    (reviewRequirement, reviewers) => {
      const { container } = render(
        <SessionLinkBadge
          link={{ label: "pr", url: "https://github.com/org/repo/pull/103" }}
          prInfo={{
            ...info,
            reviewRequirement,
            reviewDecision: null,
            reviewers: {
              ...reviewers,
              pending: "pending" in reviewers ? [...reviewers.pending] : [],
            },
          }}
        />,
      );
      expect(container.querySelectorAll("[data-pr-reviewers]")).toHaveLength(1);
    },
  );

  it("keeps the badge requirement-driven: raw changes_requested without reviewers stays hidden", () => {
    const { container } = render(
      <SessionLinkBadge
        link={{ label: "pr", url: "https://github.com/org/repo/pull/103" }}
        prInfo={{
          ...info,
          reviewDecision: "changes_requested",
          reviewers: null,
          reviewRequirement: "none",
        }}
      />,
    );
    expect(container.querySelector("[data-pr-reviewers]")).toBeNull();
    expect(screen.getByLabelText("Changes requested")).toBeInTheDocument();
  });

  it("shows the reviewer badge when GitHub requires review and reviewers are unknown", () => {
    const { container } = render(
      <SessionLinkBadge
        link={{ label: "pr", url: "https://github.com/org/repo/pull/103" }}
        prInfo={{ ...info, reviewers: null, reviewRequirement: "required" }}
      />,
    );
    expect(container.querySelector("[data-pr-reviewers]")).not.toBeNull();
  });

  describe("hover cards", () => {
    const cardInfo: PrInfo = {
      ...info,
      ciStatus: "failure",
      reviewDecision: null,
      reviewRequirement: "none",
      reviewers: {
        approved: ["xena", "alice"],
        changesRequested: ["yuri", "alice"],
        pending: [
          { name: "core", team: true },
          { name: "zed", team: false },
        ],
      },
      checks: [
        { name: "lint", state: "passed" },
        { name: "e2e", state: "pending" },
        { name: "test", state: "failed" },
        { name: "gate", state: "failed" },
      ],
    };

    function renderBadge(prInfo: PrInfo = cardInfo) {
      return render(
        <SessionLinkBadge
          link={{ label: "pr", url: "https://github.com/org/repo/pull/200" }}
          prInfo={prInfo}
        />,
      );
    }

    function open(trigger: HTMLElement) {
      fireEvent.mouseEnter(trigger);
      act(() => {
        vi.advanceTimersByTime(100);
      });
    }

    function rows() {
      return [...document.querySelectorAll("[data-pr-card-row]")].map((row) => ({
        text: row.textContent,
        tone: row.querySelector("[data-pr-card-dot]")?.getAttribute("data-pr-card-dot"),
      }));
    }

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it("orders reviewer rows changes requested, pending, approved without duplicates", () => {
      const { container } = renderBadge();
      const trigger = container.querySelector("[data-pr-reviewers]")?.parentElement as HTMLElement;
      expect(trigger).not.toHaveAttribute("title");
      open(trigger);
      expect(rows()).toEqual([
        { text: "@yuri", tone: "error" },
        { text: "@alice", tone: "error" },
        { text: "coreteam", tone: "attention" },
        { text: "@zed", tone: "attention" },
        { text: "@xena", tone: "ready" },
      ]);
      expect(document.querySelector("[data-pr-card]")?.closest("a")).toBeNull();
    });

    it("orders check rows failed, pending, passed with no totals", () => {
      const { container } = renderBadge();
      open(container.querySelector("[role='group']") as HTMLElement);
      expect(rows()).toEqual([
        { text: "test", tone: "error" },
        { text: "gate", tone: "error" },
        { text: "e2e", tone: "attention" },
        { text: "lint", tone: "ready" },
      ]);
      expect(document.querySelector("[data-pr-card-more]")).toBeNull();
      expect(document.querySelector("[data-pr-card]")?.closest("a")).toBeNull();
    });

    it("caps checks at 8 rows with a +N more line", () => {
      const checks = Array.from({ length: 13 }, (_, i) => ({
        name: `check-${i}`,
        state: "passed" as const,
      }));
      const { container } = renderBadge({ ...cardInfo, checks });
      open(container.querySelector("[role='group']") as HTMLElement);
      expect(rows()).toHaveLength(8);
      expect(document.querySelector("[data-pr-card-more]")).toHaveTextContent("+5 more");
    });

    describe("CI icon state", () => {
      const svg = (c: HTMLElement, label: string) => c.querySelector(`svg[aria-label='${label}']`);
      const RUNNING = "CI failing, checks still running";

      it("shows a red clock while a check failed and others run", () => {
        const { container } = renderBadge();
        const icon = svg(container, RUNNING);
        expect(icon).not.toBeNull();
        expect(icon).toHaveAttribute("stroke", "var(--color-status-error)");
        expect(icon?.querySelector("circle[r='10']")).not.toBeNull();
        expect(icon?.querySelector("path[d='M12 6v6l4 2']")).not.toBeNull();
        expect(svg(container, "CI failing")).toBeNull();
        expect(container.querySelector("[role='group']")).toHaveAttribute("aria-label", RUNNING);
      });

      it("shows the red clock when the rollup is pending but a check failed", () => {
        const { container } = renderBadge({ ...cardInfo, ciStatus: "pending" });
        expect(svg(container, RUNNING)).not.toBeNull();
      });

      it("shows a red cross when all checks finished with a failure", () => {
        const { container } = renderBadge({
          ...cardInfo,
          checks: [
            { name: "lint", state: "passed" },
            { name: "test", state: "failed" },
          ],
        });
        const icon = svg(container, "CI failing");
        expect(icon).not.toBeNull();
        expect(icon?.querySelector("path[d='M18 6 6 18M6 6l12 12']")).not.toBeNull();
        expect(svg(container, RUNNING)).toBeNull();
      });

      it("keeps the yellow clock for pending without failures", () => {
        const { container } = renderBadge({
          ...cardInfo,
          ciStatus: "pending",
          checks: [
            { name: "lint", state: "passed" },
            { name: "e2e", state: "pending" },
          ],
        });
        expect(svg(container, "CI pending")).toHaveAttribute(
          "stroke",
          "var(--color-status-attention)",
        );
      });

      it("keeps the red cross for GitLab failures without checks", () => {
        const { container } = render(
          <SessionLinkBadge
            link={{ label: "pr", url: "https://gitlab.com/org/repo/-/merge_requests/3" }}
            prInfo={{ ...cardInfo, checks: undefined }}
          />,
        );
        expect(svg(container, "CI failing")).not.toBeNull();
      });
    });

    it("keeps the native title when no check rows exist", () => {
      const { container } = renderBadge({ ...cardInfo, checks: null });
      const status = container.querySelector("[aria-label='CI failing']")?.parentElement;
      expect(status).toHaveAttribute("title", "CI failing");
      open(status as HTMLElement);
      expect(document.querySelector("[data-pr-card]")).toBeNull();
    });

    it("keeps the card open when the pointer leaves and re-enters within the grace", () => {
      const { container } = renderBadge();
      const trigger = container.querySelector("[data-pr-reviewers]")?.parentElement as HTMLElement;
      open(trigger);
      fireEvent.mouseLeave(trigger);
      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(document.querySelector("[data-pr-card]")).not.toBeNull();
      fireEvent.mouseEnter(trigger);
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(document.querySelector("[data-pr-card]")).not.toBeNull();
      fireEvent.mouseLeave(trigger);
      act(() => {
        vi.advanceTimersByTime(150);
      });
      expect(document.querySelector("[data-pr-card]")).toBeNull();
    });

    it("does not prevent the desktop click so the badge link opens the PR", () => {
      const { container } = renderBadge();
      const trigger = container.querySelector("[data-pr-reviewers]")?.parentElement as HTMLElement;
      expect(fireEvent.click(trigger)).toBe(true);
    });

    it("opens on focus, links the tooltip, and closes on Escape or blur", () => {
      const { container } = renderBadge();
      const trigger = container.querySelector("[data-pr-reviewers]")?.parentElement as HTMLElement;
      expect(trigger).toHaveAttribute("tabindex", "0");
      expect(trigger).toHaveAttribute("aria-label", expect.stringContaining("Approvals: 2"));
      fireEvent.focus(trigger);
      act(() => {
        vi.advanceTimersByTime(100);
      });
      const card = document.querySelector("[data-pr-card]");
      expect(card).toHaveAttribute("role", "tooltip");
      expect(trigger).toHaveAttribute("aria-describedby", card?.id);
      fireEvent.keyDown(trigger, { key: "Escape" });
      expect(document.querySelector("[data-pr-card]")).toBeNull();
      fireEvent.focus(trigger);
      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(document.querySelector("[data-pr-card]")).not.toBeNull();
      fireEvent.blur(trigger);
      expect(document.querySelector("[data-pr-card]")).toBeNull();
    });

    it("shows only one card at a time", () => {
      const { container } = renderBadge();
      const [ci, reviewers] = container.querySelectorAll<HTMLElement>("[role='group']");
      open(ci as HTMLElement);
      expect(document.querySelectorAll("[data-pr-card]")).toHaveLength(1);
      expect(rows()[0]?.text).toBe("test");
      open(reviewers as HTMLElement);
      expect(document.querySelectorAll("[data-pr-card]")).toHaveLength(1);
      expect(rows()[0]?.text).toBe("@yuri");
      open(ci as HTMLElement);
      expect(document.querySelectorAll("[data-pr-card]")).toHaveLength(1);
      expect(rows()[0]?.text).toBe("test");
    });

    it("keeps merge conflict and review facts reachable beside the check card", () => {
      renderBadge({
        ...cardInfo,
        mergeConflict: true,
        reviewDecision: "review_required",
        reviewRequirement: "unavailable",
      });
      expect(screen.getByTitle("Merge conflict")).toBeInTheDocument();
      expect(screen.getByTitle(/GitHub requires review/)).toHaveAttribute(
        "title",
        "GitHub requires review\nNative review policy unavailable",
      );
    });

    it("ignores a tap inside the card", () => {
      vi.stubGlobal("matchMedia", (query: string) => ({
        matches: query === "(hover: none) and (pointer: coarse)",
      }));
      const { container } = renderBadge();
      const trigger = container.querySelector("[data-pr-reviewers]")?.parentElement as HTMLElement;
      fireEvent.click(trigger);
      const card = document.querySelector("[data-pr-card]") as HTMLElement;
      fireEvent.pointerDown(card);
      fireEvent.pointerUp(card);
      expect(fireEvent.click(card)).toBe(true);
      expect(document.querySelector("[data-pr-card]")).not.toBeNull();
      fireEvent.pointerDown(document.body);
      expect(document.querySelector("[data-pr-card]")).toBeNull();
    });

    it("keeps the card open when focus moves from the trigger into the card, closes when it leaves", () => {
      const { container } = renderBadge();
      const trigger = container.querySelector("[data-pr-reviewers]")?.parentElement as HTMLElement;
      open(trigger);
      const card = document.querySelector("[data-pr-card]") as HTMLElement;
      expect(card).toHaveAttribute("tabindex", "-1");
      fireEvent.blur(trigger, { relatedTarget: card });
      expect(document.querySelector("[data-pr-card]")).not.toBeNull();
      fireEvent.blur(trigger, { relatedTarget: document.body });
      expect(document.querySelector("[data-pr-card]")).toBeNull();
    });

    it("pins the card on a touch tap without navigating", () => {
      vi.stubGlobal("matchMedia", (query: string) => ({
        matches: query === "(hover: none) and (pointer: coarse)",
      }));
      const { container } = renderBadge();
      const trigger = container.querySelector("[data-pr-reviewers]")?.parentElement as HTMLElement;
      expect(fireEvent.click(trigger)).toBe(false);
      expect(document.querySelector("[data-pr-card]")).not.toBeNull();
      fireEvent.pointerDown(document.body);
      expect(document.querySelector("[data-pr-card]")).toBeNull();
    });
  });

  it("keeps people metadata independent from failing CI and explains the conflict", () => {
    render(
      <SessionLinkBadge
        link={{ label: "pr", url: "https://github.com/org/repo/pull/104" }}
        prInfo={{
          ...info,
          ciStatus: "failure",
          reviewDecision: "changes_requested",
          mergeConflict: true,
        }}
      />,
    );
    expect(screen.getByLabelText("CI failing")).toBeInTheDocument();
    expect(screen.getByTitle(/CI failing/)).toHaveAttribute(
      "title",
      "CI failing\nChanges requested",
    );
    expect(screen.getByTitle("Merge conflict")).toContainElement(
      screen.getByLabelText("Merge conflict"),
    );
    expect(personByLabel(/Approvals: 2/)).toHaveTextContent("2");
  });

  it("uses fetched reviewer data and omits GitHub metadata on GitLab links", () => {
    usePrInfoMock.mockReturnValue(info);
    const { rerender } = render(
      <SessionLinkBadge link={{ label: "pr", url: "https://github.com/org/repo/pull/105" }} />,
    );
    expect(personByLabel(/Approvals: 2/)).toBeInTheDocument();
    rerender(
      <SessionLinkBadge
        link={{ label: "gitlab-pr", url: "https://gitlab.example/org/repo/-/merge_requests/105" }}
        prInfo={info}
      />,
    );
    expect(screen.queryByLabelText(/Approvals: 2/)).not.toBeInTheDocument();
    expect(screen.getByLabelText("Approved")).toBeInTheDocument();
  });

  it("uses green only for fulfilled required review with no current changes request", () => {
    render(
      <SessionLinkBadge
        link={{ label: "pr", url: "https://github.com/org/repo/pull/106" }}
        prInfo={{ ...info, reviewers: { approved: ["alice", "bob"], changesRequested: [] } }}
      />,
    );
    expect(personByLabel(/Approvals: 2/)).toHaveClass("text-[var(--color-status-ready)]");
  });

  it("gives aggregate changes_requested red priority when reviewer history is unavailable", () => {
    const { container } = render(
      <SessionLinkBadge
        link={{ label: "pr", url: "https://github.com/org/repo/pull/107" }}
        prInfo={{ ...info, reviewDecision: "changes_requested", reviewers: null }}
      />,
    );
    const person = container.querySelector("[data-pr-reviewers]");
    expect(person).toHaveClass("text-[var(--color-status-error)]");
    expect(person).toHaveTextContent("");
    expect(person?.parentElement).toHaveAttribute(
      "title",
      "Changes requested\nReview history unavailable",
    );
  });

  it.each([
    [null, ""],
    [{ approved: [], changesRequested: [] }, "0"],
  ] as const)(
    "distinguishes unknown from complete-empty received history (%j)",
    (reviewers, text) => {
      const { container } = render(
        <SessionLinkBadge
          link={{ label: "pr", url: "https://github.com/org/repo/pull/108" }}
          prInfo={{
            ...info,
            reviewDecision: "review_required",
            reviewers: reviewers ? { approved: [], changesRequested: [] } : null,
          }}
        />,
      );
      const person = container.querySelector("[data-pr-reviewers]");
      expect(person).toHaveTextContent(text);
      expect(person).toHaveClass("text-[var(--color-status-attention)]");
    },
  );

  it("renders injected PR info without fetching for that badge", () => {
    usePrInfoMock.mockReturnValue({
      state: null,
      reviewDecision: null,
      ciStatus: null,
      canMerge: false,
      totalThreads: 0,
      unresolvedThreads: 0,
    });

    render(
      <SessionLinkBadge
        link={{ label: "pr", url: "https://github.com/org/repo/pull/99" }}
        prInfo={{
          state: "open",
          reviewDecision: "approved",
          ciStatus: "success",
          canMerge: true,
          mergeConflict: false,
          totalThreads: 2,
          unresolvedThreads: 0,
        }}
      />,
    );

    expect(screen.getByRole("link")).toHaveTextContent("#99");
    expect(screen.getByLabelText("Approved")).toBeInTheDocument();
    expect(usePrInfoMock).toHaveBeenCalledWith(undefined);
  });

  it("renders compact PR indicators from reviewDecision when CI passes", () => {
    usePrInfoMock.mockReturnValue({
      state: "open",
      reviewDecision: "approved",
      ciStatus: "success",
      canMerge: true,
      totalThreads: 3,
      unresolvedThreads: 1,
    });

    render(<SessionLinkBadge link={{ label: "pr", url: "https://github.com/org/repo/pull/42" }} />);

    expect(screen.getByRole("link")).toHaveTextContent("#42");
    expect(screen.getByLabelText("Approved")).toBeInTheDocument();
    expect(screen.getByTitle("1 unresolved of 3 threads")).toBeInTheDocument();
  });

  it("renders changes-requested composite when CI passes and review requests changes", () => {
    usePrInfoMock.mockReturnValue({
      state: "open",
      reviewDecision: "changes_requested",
      ciStatus: "success",
      canMerge: false,
      totalThreads: 0,
      unresolvedThreads: 0,
    });

    render(<SessionLinkBadge link={{ label: "pr", url: "https://github.com/org/repo/pull/55" }} />);

    expect(screen.getByLabelText("Changes requested")).toBeInTheDocument();
  });

  it("suppresses review badge when CI is failing", () => {
    usePrInfoMock.mockReturnValue({
      state: "open",
      reviewDecision: "approved",
      ciStatus: "failure",
      canMerge: false,
      totalThreads: 0,
      unresolvedThreads: 0,
    });

    render(<SessionLinkBadge link={{ label: "pr", url: "https://github.com/org/repo/pull/60" }} />);

    expect(screen.queryByLabelText("Approved")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Changes requested")).not.toBeInTheDocument();
  });

  it("suppresses review badge when CI is pending", () => {
    usePrInfoMock.mockReturnValue({
      state: "open",
      reviewDecision: "approved",
      ciStatus: "pending",
      canMerge: false,
      totalThreads: 0,
      unresolvedThreads: 0,
    });

    render(<SessionLinkBadge link={{ label: "pr", url: "https://github.com/org/repo/pull/61" }} />);

    expect(screen.queryByLabelText("Approved")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Changes requested")).not.toBeInTheDocument();
  });

  it("suppresses review badge and CI dot when CI status is null", () => {
    usePrInfoMock.mockReturnValue({
      state: "open",
      reviewDecision: "approved",
      ciStatus: null,
      canMerge: false,
      totalThreads: 0,
      unresolvedThreads: 0,
    });

    const { container } = render(
      <SessionLinkBadge link={{ label: "pr", url: "https://github.com/org/repo/pull/62" }} />,
    );

    expect(screen.queryByLabelText("Approved")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Changes requested")).not.toBeInTheDocument();
    expect(container.querySelectorAll("svg")).toHaveLength(1); // only the GitHub icon
  });

  it("renders CI passing dot when CI passes but review_required", () => {
    usePrInfoMock.mockReturnValue({
      state: "open",
      reviewDecision: "review_required",
      ciStatus: "success",
      canMerge: false,
      totalThreads: 0,
      unresolvedThreads: 0,
    });

    render(<SessionLinkBadge link={{ label: "pr", url: "https://github.com/org/repo/pull/63" }} />);

    expect(screen.queryByLabelText("Approved")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Changes requested")).not.toBeInTheDocument();
    expect(screen.getByLabelText("CI passing")).toBeInTheDocument();
  });

  it("renders CI passing dot when CI passes but reviewDecision is null", () => {
    usePrInfoMock.mockReturnValue({
      state: "open",
      reviewDecision: null,
      ciStatus: "success",
      canMerge: true,
      totalThreads: 0,
      unresolvedThreads: 0,
    });

    render(<SessionLinkBadge link={{ label: "pr", url: "https://github.com/org/repo/pull/64" }} />);

    expect(screen.queryByLabelText("Approved")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Changes requested")).not.toBeInTheDocument();
    expect(screen.getByLabelText("CI passing")).toBeInTheDocument();
  });

  it("renders merge-conflict badge when prInfo reports a conflict", () => {
    usePrInfoMock.mockReturnValue({
      state: null,
      reviewDecision: null,
      ciStatus: null,
      canMerge: false,
      mergeConflict: false,
      totalThreads: 0,
      unresolvedThreads: 0,
    });

    render(
      <SessionLinkBadge
        link={{ label: "pr", url: "https://github.com/org/repo/pull/70" }}
        prInfo={{
          state: "open",
          reviewDecision: null,
          ciStatus: "success",
          canMerge: false,
          mergeConflict: true,
          totalThreads: 0,
          unresolvedThreads: 0,
        }}
      />,
    );

    expect(screen.getByLabelText("Merge conflict")).toBeInTheDocument();
  });

  it("omits merge-conflict badge when prInfo reports no conflict", () => {
    usePrInfoMock.mockReturnValue({
      state: null,
      reviewDecision: null,
      ciStatus: null,
      canMerge: false,
      mergeConflict: false,
      totalThreads: 0,
      unresolvedThreads: 0,
    });

    render(
      <SessionLinkBadge
        link={{ label: "pr", url: "https://github.com/org/repo/pull/71" }}
        prInfo={{
          state: "open",
          reviewDecision: null,
          ciStatus: "success",
          canMerge: true,
          mergeConflict: false,
          totalThreads: 0,
          unresolvedThreads: 0,
        }}
      />,
    );

    expect(screen.queryByLabelText("Merge conflict")).not.toBeInTheDocument();
  });

  it("renders tracker badges without PR status indicators", () => {
    usePrInfoMock.mockReturnValue({
      state: null,
      reviewDecision: null,
      ciStatus: null,
      canMerge: false,
      totalThreads: 0,
      unresolvedThreads: 0,
    });

    render(
      <SessionLinkBadge
        link={{ label: "tracker", url: "https://jira.example.com/browse/WEB-42" }}
      />,
    );

    expect(screen.getByRole("link")).toHaveTextContent("WEB-42");
    expect(screen.queryByLabelText("Approved")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Changes requested")).not.toBeInTheDocument();
  });
});
