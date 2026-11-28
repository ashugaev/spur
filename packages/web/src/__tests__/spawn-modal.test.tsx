import { createRef } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SpawnModal, type SpawnModalMode } from "@/components/SpawnModal";
import { PRIMARY_BUTTON_CLASS } from "@/design/classes";
import type { UseVoiceInput } from "@/hooks/useVoiceInput";
import type { ReasoningIntent } from "@/lib/reasoning-effort";
import { PRIMARY_SUBMIT_HINT } from "@/lib/submit-hotkeys";

vi.mock("@/components/ModelReasoningField", () => ({
  ModelReasoningField: ({
    reasoningLabel,
    ariaLabel,
    onReasoningChange,
    lifecycle,
    submitting,
  }: {
    reasoningLabel: string;
    ariaLabel: string;
    onReasoningChange: (intent: ReasoningIntent) => void;
    lifecycle?: boolean;
    submitting?: boolean;
  }) => (
    <>
      <select aria-label={ariaLabel}>
        <option value="model">Model</option>
      </select>
      <select
        aria-label={reasoningLabel}
        disabled={submitting}
        onChange={(event) =>
          onReasoningChange(
            event.target.value === "default"
              ? { kind: lifecycle ? "clear" : "default-new" }
              : { kind: "explicit", level: "high" },
          )
        }
      >
        <option value="default">Reasoning · Default</option>
        <option value="high">Reasoning · High</option>
      </select>
    </>
  ),
}));

function makeVoiceInput(overrides: Partial<UseVoiceInput> = {}): UseVoiceInput {
  return {
    canUseVoice: false,
    clearVoiceError: vi.fn(),
    cancelRecording: vi.fn(),
    confirmDraft: vi.fn(),
    discardRetainedTake: vi.fn(),
    dismissModal: vi.fn(),
    hasRetainedTake: false,
    openDraft: vi.fn(),
    playRetainedTake: vi.fn(),
    recording: false,
    retainedTakePlaying: false,
    retryRetainedTake: vi.fn(),
    setVoiceDraft: vi.fn(),
    stopAndSend: vi.fn(),
    toggleRecording: vi.fn(),
    voiceBusy: null,
    voiceDraft: "",
    voiceError: null,
    voiceModalOpen: false,
    ...overrides,
  };
}

const spawnMode: SpawnModalMode = {
  kind: "spawn",
  project: { value: "", onChange: vi.fn(), options: [{ id: "p1", label: "Project One" }] },
  model: {
    value: null,
    onChange: vi.fn(),
    spawnDefaults: { model: null, worktree: null, loading: false, error: null },
    carry: null,
    onResolvedChange: vi.fn(),
    reasoningIntent: { kind: "default-new" },
    onReasoningChange: vi.fn(),
  },
  branch: { value: "", onChange: vi.fn() },
  workspaceMode: { value: "worktree", onChange: vi.fn() },
  planMode: { value: false, onChange: vi.fn() },
  selfDestruct: { value: false, onChange: vi.fn() },
  steps: { items: [], onUpdate: vi.fn(), onAdd: vi.fn(), onRemove: vi.fn() },
};

const respawnMode: SpawnModalMode = {
  kind: "respawn",
  model: {
    value: null,
    onChange: vi.fn(),
    spawnDefaults: { model: null, worktree: null, loading: false, error: null },
    carry: null,
    onResolvedChange: vi.fn(),
    reasoningIntent: { kind: "default-new" },
    onReasoningChange: vi.fn(),
  },
};

const deskMode: SpawnModalMode = {
  kind: "desk",
  model: {
    value: null,
    onChange: vi.fn(),
    spawnDefaults: { model: null, worktree: null, loading: false, error: null },
    carry: null,
    onResolvedChange: vi.fn(),
    reasoningIntent: { kind: "default-new" },
    onReasoningChange: vi.fn(),
  },
  branch: { value: "", onChange: vi.fn() },
  planMode: { value: false, onChange: vi.fn() },
  steps: { items: [], onUpdate: vi.fn(), onAdd: vi.fn(), onRemove: vi.fn() },
};

function renderModal(mode: SpawnModalMode, overrides: Record<string, unknown> = {}) {
  const onSubmit = vi.fn();
  const onClose = vi.fn();
  const props = {
    mode,
    title: "Modal",
    onClose,
    canClose: true,
    onSubmit,
    submitting: false,
    submitLabel: "Go",
    submitBusyAriaLabel: "Going",
    submitDisabled: false,
    showCancel: false,
    agent: "claude" as const,
    onAgentChange: vi.fn(),
    agentAriaLabel: "Agent",
    prompt: "",
    onPromptChange: vi.fn(),
    promptRef: createRef<HTMLTextAreaElement>(),
    promptPlaceholder: "Prompt",
    clearLabel: "Clear",
    attachments: [],
    onAddFiles: vi.fn(),
    onRemoveAttachment: vi.fn(),
    voice: makeVoiceInput(),
    slashEndpoint: null,
    history: { entries: [], onSelect: vi.fn() },
    ...overrides,
  };
  const rendered = render(<SpawnModal {...props} />);
  return {
    onSubmit,
    onClose,
    rerenderMode: (next: SpawnModalMode) =>
      rendered.rerender(<SpawnModal {...props} mode={next} />),
  };
}

describe("SpawnModal", () => {
  it("keeps the task before model and advanced settings in keyboard order", () => {
    renderModal(spawnMode, { promptAriaLabel: "Task" });
    const prompt = screen.getByRole("textbox", { name: "Task" });
    const model = screen.getByRole("combobox", { name: "Spawn model" });
    expect(prompt.compareDocumentPosition(model) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const settings = screen.getByRole("button", { name: /Settings/ });
    expect(settings).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByLabelText("branch name")).not.toBeVisible();
    fireEvent.click(settings);
    expect(screen.getByLabelText("branch name")).toBeVisible();
  });

  it("retains advanced controls and user collapse across rerenders", () => {
    const mode = { ...spawnMode, initialSettingsOpen: true } as SpawnModalMode;
    const { rerenderMode } = renderModal(mode);
    const branch = screen.getByLabelText("branch name");
    expect(branch).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /Settings/ }));
    rerenderMode({ ...mode, initialSettingsOpen: true } as SpawnModalMode);
    expect(branch).toBeInTheDocument();
    expect(branch).not.toBeVisible();
  });

  it("reveals a new settings error without stealing task focus", () => {
    const { rerenderMode } = renderModal(spawnMode, {
      promptAriaLabel: "Task",
    });
    const task = screen.getByRole("textbox", { name: "Task" });
    task.focus();
    rerenderMode({ ...spawnMode, settingsError: "workspace unavailable" } as SpawnModalMode);
    expect(screen.getByRole("button", { name: /Settings/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(task).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: /Settings/ }));
    rerenderMode({ ...spawnMode, settingsError: "workspace unavailable" } as SpawnModalMode);
    expect(screen.getByRole("button", { name: /Settings/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    rerenderMode({ ...spawnMode, settingsError: null } as SpawnModalMode);
    rerenderMode({ ...spawnMode, settingsError: "second failure" } as SpawnModalMode);
    expect(screen.getByRole("button", { name: /Settings/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it("shows standard errors and associates the branch diagnostic", () => {
    renderModal(
      {
        ...spawnMode,
        branchInvalid: true,
        branchDescriptionId: "branch-diagnostic",
        branchNotesSlot: <div id="branch-diagnostic">Choose another branch</div>,
      } as SpawnModalMode,
      {
        voice: makeVoiceInput({ voiceError: "Microphone denied" }),
        error: { message: "Connection lost. Reconnect and retry.", onDismiss: vi.fn() },
      },
    );
    expect(screen.getByLabelText("branch name")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByLabelText("branch name")).toHaveAttribute(
      "aria-describedby",
      "branch-diagnostic",
    );
    expect(screen.getAllByRole("alert")).toHaveLength(2);
  });

  it("does not create an empty settings disclosure for respawn", () => {
    renderModal(respawnMode);
    expect(screen.queryByRole("button", { name: /Settings/ })).not.toBeInTheDocument();
  });

  it("shows enabled Auto-close in the collapsed summary without expanding defaults", () => {
    renderModal({
      ...spawnMode,
      selfDestruct: { value: true, onChange: vi.fn() },
    } as SpawnModalMode);
    expect(screen.getByRole("button", { name: /Settings.*Auto-close/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it.each([
    [spawnMode, "Spawn reasoning", "default-new"],
    [respawnMode, "Respawn reasoning", "clear"],
    [deskMode, "Desk spawn reasoning", "default-new"],
  ] as const)(
    "wires %s reasoning intent to its controlled composer",
    (mode, label, defaultKind) => {
      const onReasoningChange = vi.fn();
      renderModal({ ...mode, model: { ...mode.model, onReasoningChange } });
      fireEvent.change(screen.getByLabelText(label), { target: { value: "high" } });
      expect(onReasoningChange).toHaveBeenLastCalledWith({ kind: "explicit", level: "high" });
      fireEvent.change(screen.getByLabelText(label), { target: { value: "default" } });
      expect(onReasoningChange).toHaveBeenLastCalledWith({ kind: defaultKind });
    },
  );
  it("spawn mode renders project, workspace, self-destruct, steps, and prompt", () => {
    renderModal(spawnMode);
    fireEvent.click(screen.getByRole("button", { name: /Settings/ }));
    expect(screen.getByLabelText("Spawn project")).toBeInTheDocument();
    expect(screen.getByLabelText("Agent")).toBeInTheDocument();
    expect(screen.getByLabelText("branch name")).toBeInTheDocument();
    expect(screen.getByLabelText("workspace mode")).toBeInTheDocument();
    expect(screen.getByLabelText("Plan")).toBeInTheDocument();
    expect(screen.getByLabelText("Auto-close session")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add step" })).toBeInTheDocument();
  });

  it("insets the fullscreen mobile panel on all sides by the display safe area", () => {
    renderModal(spawnMode);
    const panel = screen.getByRole("dialog").firstElementChild;
    expect(panel).not.toBeNull();
    const className = panel?.className ?? "";
    expect(className).toContain("pt-[max(1rem,var(--safe-top))]");
    expect(className).toContain("pb-[max(1rem,var(--safe-bottom))]");
    expect(className).toContain("pl-[max(1rem,var(--safe-left))]");
    expect(className).toContain("pr-[max(1rem,var(--safe-right))]");
    expect(className).not.toMatch(/(^|\s)p-4(\s|$)/);
    expect(className).toContain("sm:p-5");
  });

  it("explains the disabled project select instead of showing a blank box when no projects are configured", () => {
    renderModal({
      ...spawnMode,
      project: { value: "", onChange: vi.fn(), options: [] },
    });
    expect(screen.getByLabelText("Spawn project")).toBeDisabled();
    expect(screen.getByText("No projects configured yet.")).toBeInTheDocument();
  });

  it("spawn mode selects expose only concrete options, never a Default/Select placeholder", () => {
    renderModal(spawnMode);
    const projectOptions = screen.getByLabelText("Spawn project").querySelectorAll("option");
    expect(projectOptions).toHaveLength(
      spawnMode.kind === "spawn" ? spawnMode.project.options.length : 0,
    );
    expect([...projectOptions].map((option) => option.textContent)).toEqual(["Project One"]);

    const workspaceOptions = [
      ...screen.getByLabelText("workspace mode").querySelectorAll("option"),
    ].map((option) => option.textContent);
    expect(workspaceOptions).toEqual(["Worktree", "Shared"]);
  });

  it("spawn mode renders no session mode combobox when sessionMode is undefined", () => {
    renderModal(spawnMode);
    expect(screen.queryByRole("combobox", { name: "Spawn session mode" })).not.toBeInTheDocument();
  });

  it("spawn mode renders the session mode combobox with options and fires onChange", () => {
    const onChange = vi.fn();
    renderModal({
      ...spawnMode,
      sessionMode: {
        value: "manager",
        onChange,
        options: [
          { value: "manager", label: "manager" },
          { value: "council", label: "council" },
        ],
      },
    });
    fireEvent.click(screen.getByRole("button", { name: /Settings/ }));
    const select = screen.getByRole("combobox", { name: "Spawn session mode" });
    expect(select).toHaveValue("manager");
    fireEvent.change(select, { target: { value: "council" } });
    expect(onChange).toHaveBeenCalledWith("council");
  });

  it("respawn and desk modes render no session mode combobox", () => {
    renderModal(respawnMode);
    expect(screen.queryByRole("combobox", { name: "Spawn session mode" })).not.toBeInTheDocument();
    renderModal(deskMode);
    expect(screen.queryByRole("combobox", { name: "Spawn session mode" })).not.toBeInTheDocument();
  });

  it("respawn mode renders agent + model + prompt only", () => {
    renderModal(respawnMode);
    expect(screen.getByLabelText("Agent")).toBeInTheDocument();
    expect(screen.queryByLabelText("Spawn project")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("workspace mode")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Auto-close session")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("branch name")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add step" })).not.toBeInTheDocument();
  });

  it("desk mode renders agent + model + branch + plan + steps but no project", () => {
    renderModal(deskMode);
    fireEvent.click(screen.getByRole("button", { name: /Settings/ }));
    expect(screen.getByLabelText("Agent")).toBeInTheDocument();
    expect(screen.getByLabelText("branch name")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add step" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Spawn project")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Desk spawn model")).toBeInTheDocument();
    expect(screen.queryByLabelText("Spawn model")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Respawn model")).not.toBeInTheDocument();
  });

  it("does not submit via primary hotkey when submitDisabled", () => {
    const { onSubmit } = renderModal(respawnMode, {
      promptAriaLabel: "Prompt input",
      submitDisabled: true,
    });
    const textarea = screen.getByLabelText("Prompt input");
    textarea.focus();
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("submits via primary hotkey with focus in the prompt textarea (container handler)", () => {
    const { onSubmit } = renderModal(respawnMode, { promptAriaLabel: "Prompt input" });
    const textarea = screen.getByLabelText("Prompt input");
    textarea.focus();
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("renders a single footer with slash, history, cancel, and submit", () => {
    renderModal(deskMode, { showCancel: true, slashEndpoint: "/api/x" });
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Go/ })).toBeInTheDocument();
  });

  it("preserves primary recipe colors and submit shortcut foreground inheritance", () => {
    renderModal(spawnMode);
    const submit = screen.getByRole("button", { name: "Go" });
    const hint = screen.getByText(PRIMARY_SUBMIT_HINT);
    const recipeColors = PRIMARY_BUTTON_CLASS.split(/\s+/).filter((name) =>
      /^(?:hover:)?(?:bg|text)-\[var\(--color-/.test(name),
    );
    expect(recipeColors).toHaveLength(3);
    expect(submit).toHaveClass(...recipeColors);
    expect(submit).toContainElement(hint);
    expect(hint).toHaveAttribute("aria-hidden", "true");
    for (
      let element: HTMLElement | null = hint;
      element && element !== submit;
      element = element.parentElement
    ) {
      expect(element.className).not.toMatch(/(?:^|\s)(?:[a-z-]+:)*text-\[(?:color:)?var\(--color-/);
      expect(element.style.color).toBe("");
    }
  });

  it("disables close and cancel and gates backdrop click when canClose is false", () => {
    const { onClose } = renderModal(spawnMode, { canClose: false, showCancel: true });
    const closeButton = screen.getByRole("button", { name: "Close" });
    expect(closeButton).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    fireEvent.click(document.querySelector(".fixed.inset-0") as Element);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes on backdrop click when canClose is true", () => {
    const { onClose } = renderModal(spawnMode);
    fireEvent.click(document.querySelector(".fixed.inset-0") as Element);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each([spawnMode, respawnMode, deskMode])(
    "freezes reasoning while the %s composer submits",
    (mode) => {
      renderModal(mode, { submitting: true, submitDisabled: true });
      const select = screen.getByRole("combobox", { name: /reasoning/i });
      expect(select).toBeDisabled();
    },
  );

  it("shows a spinner and accessible verb on the submit button while submitting", () => {
    renderModal(deskMode, { submitting: true, submitDisabled: true });
    const submitButton = screen.getByRole("button", { name: "Going" });
    expect(submitButton.querySelector(".voice-spinner")).not.toBeNull();
    expect(screen.getByText("Go").parentElement).toHaveClass("invisible");
    expect(submitButton).toHaveAttribute("aria-busy", "true");
    expect(submitButton).toBeDisabled();
  });

  it("owns responsive panel and prompt sizing for every caller", () => {
    renderModal(spawnMode, { promptAriaLabel: "Prompt input" });
    const panel = document.querySelector(".fixed.inset-0")?.firstElementChild;
    expect(panel).not.toBeNull();
    expect(panel).toHaveClass("h-[100dvh]");
    expect(panel).toHaveClass("w-screen");
    expect(panel).toHaveClass("sm:max-w-[37.5rem]");
    expect(panel).toHaveClass("sm:h-auto", "sm:max-h-[calc(100dvh-4rem)]");
    expect(document.querySelector("[data-spawn-modal-body]")).toHaveClass(
      "overflow-y-auto",
      "overscroll-y-auto",
    );
    expect(screen.getByLabelText("Prompt input")).toHaveClass(
      "min-h-[calc(6em+7.5rem+2px)]",
      "resize-none",
      "overflow-y-auto",
    );
  });

  it("keeps optional controls in the reachable modal body", () => {
    renderModal(
      {
        ...respawnMode,
        noteSlot: <div>Pull request warning</div>,
        artifactSlot: <div>Startup images</div>,
      },
      { voice: makeVoiceInput({ voiceError: "Voice failed" }) },
    );

    const controls = document.querySelector("[data-spawn-modal-body]");
    const extras = document.querySelector("[data-spawn-modal-extras]");
    expect(controls).toHaveTextContent("Pull request warning");
    expect(extras).toHaveTextContent("Voice failed");
    expect(extras).toHaveTextContent("Startup images");
    expect(controls).toHaveClass("overflow-y-auto", "overscroll-y-auto");
  });
});
