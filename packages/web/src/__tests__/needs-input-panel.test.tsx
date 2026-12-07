import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NeedsInputPanel } from "@/components/NeedsInputPanel";
import type { DashboardSession, SessionRequest, SpurSessionArtifact } from "@/lib/types";

vi.mock("next/link", () => ({
  default: ({ children, href, ...props }: { children: ReactNode; href: string }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock("@/components/SessionDetail", () => ({
  ArtifactLightbox: ({
    artifact,
    position,
    onNext,
    onClose,
  }: {
    artifact: SpurSessionArtifact;
    position: { index: number; total: number };
    onNext: () => void;
    onClose: () => void;
  }) => (
    <div aria-label={`Artifact preview ${artifact.name}`} role="dialog">
      {position.index} / {position.total}
      <button type="button" onClick={onNext}>
        Next artifact
      </button>
      <button type="button" onClick={onClose}>
        Close artifact preview
      </button>
    </div>
  ),
}));

function makeSession(
  request: SessionRequest | undefined,
): Pick<DashboardSession, "id" | "request" | "artifacts" | "lastActivityAt"> {
  return {
    id: "api-a1",
    request,
    artifacts: [],
    lastActivityAt: new Date().toISOString(),
  };
}

const question = {
  kind: "question" as const,
  id: "q-1",
  question: "Pick the row treatment",
  options: [
    { text: "Icon button", value: "icon" },
    { text: "Inline preview", value: "preview" },
  ],
  images: ["design/a.png", "design/b.png"],
} satisfies SessionRequest;

const consent = {
  kind: "consent" as const,
  id: "c-1",
  summary: "Adds --project to spur spawn",
  surfaces: ["cli: spur spawn --project", "web: Spawn dialog project select"],
  manifestArtifact: "interface-manifest.md",
  images: [],
} satisfies SessionRequest;

function mockAnswer(status: number, payload: unknown = { ok: true }) {
  const bodies: unknown[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : (input as Request).url;
    if (url === "/api/sessions/api-a1/answer" || url === "/api/sessions/api-a1/send") {
      bodies.push({ url, body: JSON.parse(String(init?.body)) });
      await gate;
      return new Response(JSON.stringify(payload), { status });
    }
    return new Response(JSON.stringify({ available: false }), { status: 200 });
  });
  return { bodies, release };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("NeedsInputPanel", () => {
  it("question option posts its value; busy disables every button; answered calls back", async () => {
    const { bodies, release } = mockAnswer(200);
    const onAnswered = vi.fn();
    render(
      <NeedsInputPanel session={makeSession(question)} surface="popover" onAnswered={onAnswered} />,
    );

    const icon = screen.getByRole("button", { name: "Icon button" });
    expect(icon).toHaveAttribute("title", "icon");
    fireEvent.click(icon);

    await waitFor(() => expect(icon).toHaveAttribute("aria-busy", "true"));
    expect(screen.getByRole("button", { name: "Inline preview" })).toBeDisabled();
    expect(bodies).toEqual([
      { url: "/api/sessions/api-a1/answer", body: { requestId: "q-1", value: "icon" } },
    ]);
    release();
    await waitFor(() => expect(onAnswered).toHaveBeenCalledOnce());
  });

  it("failed answer shows the daemon error as an alert and re-enables buttons", async () => {
    const { release } = mockAnswer(409, { error: "Question already answered or changed" });
    release();
    const onAnswered = vi.fn();
    render(
      <NeedsInputPanel session={makeSession(question)} surface="card" onAnswered={onAnswered} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Inline preview" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Question already answered or changed",
    );
    expect(screen.getByRole("button", { name: "Inline preview" })).toBeEnabled();
    expect(onAnswered).not.toHaveBeenCalled();
  });

  it("popover reply posts text through the answer route; Send waits for text", async () => {
    const { bodies, release } = mockAnswer(200);
    release();
    render(
      <NeedsInputPanel session={makeSession(question)} surface="popover" onAnswered={vi.fn()} />,
    );

    const send = screen.getByRole("button", { name: "Send" });
    expect(send).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox", { name: "Reply" }), {
      target: { value: "Icon, but smaller" },
    });
    fireEvent.click(send);

    await waitFor(() =>
      expect(bodies).toEqual([
        {
          url: "/api/sessions/api-a1/answer",
          body: { requestId: "q-1", text: "Icon, but smaller" },
        },
      ]),
    );
  });

  it("card has no reply box and names the composer as the answer path", () => {
    render(<NeedsInputPanel session={makeSession(question)} surface="card" onAnswered={vi.fn()} />);
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.getByText("Send in Message answers this question")).toBeInTheDocument();
  });

  it("thumbnails load from the artifacts route and open the lightbox across request images", async () => {
    render(<NeedsInputPanel session={makeSession(question)} surface="card" onAnswered={vi.fn()} />);

    const thumbs = screen.getAllByRole("button", { name: /^Open image/ });
    expect(thumbs).toHaveLength(2);
    expect(thumbs[0]?.querySelector("img")).toHaveAttribute(
      "src",
      "/api/sessions/api-a1/artifacts/design/a.png",
    );

    fireEvent.click(thumbs[0]!);
    expect(
      await screen.findByRole("dialog", { name: "Artifact preview design/a.png" }),
    ).toHaveTextContent("1 / 2");
    fireEvent.click(screen.getByRole("button", { name: "Next artifact" }));
    expect(
      await screen.findByRole("dialog", { name: "Artifact preview design/b.png" }),
    ).toHaveTextContent("2 / 2");
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("Claude menu posts menuId and optionIndex and has no reply box", async () => {
    const { bodies, release } = mockAnswer(200);
    release();
    render(
      <NeedsInputPanel
        session={makeSession({
          kind: "menu",
          id: "toolu_1",
          question: "Which timezone?",
          options: [
            { text: "UTC", index: 0 },
            { text: "Account", index: 1 },
          ],
        })}
        surface="popover"
        onAnswered={vi.fn()}
      />,
    );

    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Account" }));
    await waitFor(() =>
      expect(bodies).toEqual([
        { url: "/api/sessions/api-a1/answer", body: { menuId: "toolu_1", optionIndex: 1 } },
      ]),
    );
  });

  it.each([
    ["Approve", "approved"],
    ["Reject", "rejected"],
  ] as const)("consent %s posts the decision for the challenge", async (label, decision) => {
    const { bodies, release } = mockAnswer(200);
    release();
    render(<NeedsInputPanel session={makeSession(consent)} surface="card" onAnswered={vi.fn()} />);

    expect(screen.getByText("Interface consent")).toBeInTheDocument();
    expect(screen.getByText(consent.summary)).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Surfaces" })).toHaveTextContent(
      "cli: spur spawn --project",
    );
    expect(screen.getByRole("link", { name: "Open full manifest" })).toHaveAttribute(
      "href",
      "/api/sessions/api-a1/artifacts/interface-manifest.md",
    );
    fireEvent.click(screen.getByRole("button", { name: label }));

    await waitFor(() =>
      expect(bodies).toEqual([
        { url: "/api/sessions/api-a1/answer", body: { challenge: "c-1", decision } },
      ]),
    );
  });

  it("detected needs input without a request shows the terminal hint and no buttons", () => {
    render(
      <NeedsInputPanel session={makeSession(undefined)} surface="card" onAnswered={vi.fn()} />,
    );
    expect(screen.getByText("Needs input in terminal")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it.each(["sheet", "card"] as const)("consent %s has no reply box", (surface) => {
    render(
      <NeedsInputPanel session={makeSession(consent)} surface={surface} onAnswered={vi.fn()} />,
    );
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Send" })).not.toBeInTheDocument();
  });

  it("consent popover reply sends the text as a normal message", async () => {
    const { bodies, release } = mockAnswer(200);
    release();
    render(
      <NeedsInputPanel session={makeSession(consent)} surface="popover" onAnswered={vi.fn()} />,
    );

    fireEvent.change(screen.getByRole("textbox", { name: "Reply" }), {
      target: { value: "Rename the flag" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() =>
      expect(bodies).toEqual([
        { url: "/api/sessions/api-a1/send", body: { message: "Rename the flag" } },
      ]),
    );
  });
});
