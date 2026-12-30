import { createRef } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SpawnModal, type SpawnModalMode, type SpawnModalProps } from "@/components/SpawnModal";
import { PRIMARY_BUTTON_CLASS } from "@/design/classes";
import { useVoiceInput, type UseVoiceInput } from "@/hooks/useVoiceInput";
import { PRIMARY_SUBMIT_HINT } from "@/lib/submit-hotkeys";

vi.mock("@/components/SpawnModelMenu", () => ({
  SpawnModelMenu: ({ agentAriaLabel, submitting }: SpawnModalProps) => (
    <button type="button" disabled={submitting}>
      {agentAriaLabel}
    </button>
  ),
}));
vi.mock("@/hooks/useVoiceInput", () => ({ useVoiceInput: vi.fn() }));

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

const model = {
  value: null,
  onChange: vi.fn(),
  spawnDefaults: { model: null, worktree: null, loading: false, error: null },
  carry: null,
  onResolvedChange: vi.fn(),
  reasoningIntent: { kind: "default-new" } as const,
  onReasoningChange: vi.fn(),
};

const spawnMode: Extract<SpawnModalMode, { kind: "spawn" }> = {
  kind: "spawn",
  project: { value: "p1", onChange: vi.fn(), options: [{ id: "p1", label: "Project One" }] },
  model,
  branch: { value: "feature/change", onChange: vi.fn() },
  workspaceMode: { value: "worktree", onChange: vi.fn() },
  planMode: { value: false, onChange: vi.fn() },
  selfDestruct: { value: false, onChange: vi.fn() },
  steps: { items: [], onUpdate: vi.fn(), onAdd: vi.fn(), onRemove: vi.fn() },
};

const respawnMode = { kind: "respawn", model } as const;
const deskMode = {
  kind: "desk",
  model,
  branch: spawnMode.branch,
  planMode: spawnMode.planMode,
  steps: spawnMode.steps,
} as const;

function renderModal(overrides: Partial<SpawnModalProps> = {}) {
  vi.mocked(useVoiceInput).mockReturnValue(makeVoiceInput());
  const props: SpawnModalProps = {
    mode: spawnMode,
    title: "New session",
    onClose: vi.fn(),
    canClose: true,
    onSubmit: vi.fn(),
    submitting: false,
    submitLabel: "Spawn",
    submitBusyAriaLabel: "Spawning session",
    submitDisabled: false,
    agent: "claude",
    onAgentChange: vi.fn(),
    agentAriaLabel: "Agent and model",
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
  const result = render(<SpawnModal {...props} />);
  return {
    ...result,
    ...props,
    update: (next: Partial<SpawnModalProps>) =>
      result.rerender(<SpawnModal {...props} {...next} />),
  };
}

function openOptions() {
  fireEvent.click(screen.getByRole("button", { name: "Options" }));
  return screen.getByRole("dialog", { name: "Spawn options" });
}

function pressSubmit() {
  fireEvent.keyDown(screen.getByRole("textbox", { name: "Task" }), { key: "Enter", metaKey: true });
}

function pressEscape() {
  fireEvent.keyDown(document.activeElement ?? window, { key: "Escape" });
}

afterEach(() => vi.unstubAllGlobals());

describe("SpawnModal", () => {
  it("filters projects, selects one and returns focus to the project trigger", () => {
    const onChange = vi.fn();
    renderModal({
      mode: {
        ...spawnMode,
        project: {
          ...spawnMode.project,
          onChange,
          options: [
            ...spawnMode.project.options,
            { id: "p2", label: "Another Project", detail: "2 running" },
          ],
        },
      },
    });
    const trigger = screen.getByRole("button", { name: "Spawn project" });
    fireEvent.click(trigger);
    const search = screen.getByRole("textbox", { name: "Search projects" });
    expect(search).toHaveFocus();
    fireEvent.change(search, { target: { value: "another" } });
    expect(screen.queryByRole("button", { name: "Project One" })).toBeNull();
    expect(screen.getByText("2 running")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Another Project" }));
    expect(onChange).toHaveBeenCalledWith("p2");
    expect(trigger).toHaveFocus();
  });

  it("hides the composer for a confirmed empty project list but keeps the draft editable while loading", () => {
    const mode = { ...spawnMode, project: { ...spawnMode.project, options: [] } };
    const { update } = renderModal({ mode });
    expect(screen.getByText("No projects configured yet.")).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "Task" })).toBeNull();
    update({ mode: { ...mode, project: { ...mode.project, loading: true } } });
    expect(screen.getByRole("textbox", { name: "Task" })).toBeEnabled();
  });

  it("locates the restored issue inside the composer and retains a leave action when its project disappears", () => {
    const onLeaveTake = vi.fn();
    const mode = {
      ...spawnMode,
      trackerUrl: "https://jira.example.com/browse/ABC-42",
      onLeaveTake,
    };
    const { update } = renderModal({ mode, prompt: "Investigate regression" });
    const tracker = screen.getByRole("link", { name: "ABC-42" });
    expect(tracker).toHaveAttribute("href", mode.trackerUrl);
    expect(
      screen.getByRole("textbox", { name: "Task" }).closest("[data-spawn-composer]"),
    ).toContainElement(tracker);
    expect(screen.queryByRole("button", { name: "Leave Take" })).toBeNull();
    update({
      mode: {
        ...mode,
        takeCanLeave: true,
        project: { ...mode.project, value: "", options: [], disabled: true },
      },
    });
    expect(screen.getByRole("textbox", { name: "Task" })).toHaveValue("Investigate regression");
    expect(screen.getByRole("button", { name: "Spawn" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Leave Take" }));
    expect(onLeaveTake).toHaveBeenCalledOnce();
  });

  it("uses a phone sheet and focuses the search only when tapped", () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        media: query,
        matches: true,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
    renderModal();
    const trigger = screen.getByRole("button", { name: "Spawn project" });
    fireEvent.click(trigger);
    const sheet = screen.getByRole("dialog", { name: "Projects" });
    expect(within(sheet).getByRole("button", { name: "Close projects" })).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Keyboard shortcuts" })).toBeNull();
    within(sheet).getByRole("textbox", { name: "Search projects" }).focus();
    pressEscape();
    expect(trigger).toHaveFocus();
  });

  it("keeps workspace and branch controls behind Options, including explicit confirmation of the current workspace", () => {
    const workspaceChange = vi.fn();
    const mode = {
      ...spawnMode,
      workspaceMode: { ...spawnMode.workspaceMode, onChange: workspaceChange },
      baseBranch: { value: "main", onChange: vi.fn() },
    };
    const { update } = renderModal({ mode });
    expect(screen.queryByRole("textbox", { name: "branch name" })).toBeNull();
    const options = openOptions();
    expect(within(options).getByRole("checkbox", { name: "Plan" })).toHaveFocus();
    expect(within(options).getByRole("textbox", { name: "Base branch" })).toHaveValue("main");
    fireEvent.click(within(options).getByRole("radio", { name: "Worktree" }));
    expect(workspaceChange).toHaveBeenCalledExactlyOnceWith("worktree");
    fireEvent.click(within(options).getByRole("radio", { name: "Shared" }));
    expect(workspaceChange).toHaveBeenLastCalledWith("shared");
    update({ mode: { ...mode, workspaceMode: { ...mode.workspaceMode, value: "shared" } } });
    expect(within(options).queryByRole("textbox", { name: "Base branch" })).toBeNull();
    expect(within(options).getByText("Edits land in the live project checkout.")).toBeVisible();
  });

  it("counts configured follow-ups and disables their controls while Plan first is selected", () => {
    const mode = {
      ...spawnMode,
      steps: {
        ...spawnMode.steps,
        items: [
          { id: 1, value: "Run checks" },
          { id: 2, value: " " },
        ],
      },
    };
    const { update } = renderModal({ mode, prompt: "Implement feature" });
    expect(screen.getByRole("button", { name: "Options" })).toHaveTextContent("Options1");
    const options = openOptions();
    expect(within(options).getByRole("textbox", { name: "Step 1" })).toBeEnabled();
    update({ mode: { ...mode, planMode: { ...mode.planMode, value: true } } });
    expect(within(options).getByRole("textbox", { name: "Step 1" })).toBeDisabled();
    expect(within(options).getByRole("button", { name: "Add follow-up" })).toBeDisabled();
  });

  it("includes modes only where configured and dismisses the mode list before Options", () => {
    const onChange = vi.fn();
    renderModal({
      mode: {
        ...spawnMode,
        sessionMode: {
          value: "",
          onChange,
          options: [
            { value: "", label: "No mode" },
            { value: "manager", label: "Manager" },
          ],
        },
      },
    });
    const options = openOptions();
    fireEvent.click(within(options).getByRole("button", { name: /Mode/ }));
    const manager = within(options).getByRole("radio", { name: "Manager" });
    fireEvent.click(manager);
    expect(onChange).toHaveBeenCalledWith("manager");
    manager.focus();
    pressEscape();
    expect(within(options).queryByRole("group", { name: "Spawn session mode" })).toBeNull();
    expect(options).toBeVisible();
  });

  it("closes Options before the modal with Escape and restores the Options trigger", () => {
    const { onClose } = renderModal();
    openOptions();
    pressEscape();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Options" })).toHaveFocus();
    pressEscape();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("dismisses only the open panel on backdrop press", () => {
    const { onClose } = renderModal();
    openOptions();
    const modal = screen.getByRole("dialog", { name: "New session" });
    fireEvent.pointerDown(modal);
    fireEvent.click(modal);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Spawn options" })).toBeNull();
    fireEvent.click(modal);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("blocks branch conflicts for submit and hotkey, then moves Rename focus to Branch", () => {
    const { onSubmit } = renderModal({ mode: { ...spawnMode, branchConflict: true } });
    expect(screen.getByRole("button", { name: "Spawn" })).toBeDisabled();
    pressSubmit();
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    const branch = screen.getByRole("textbox", { name: "branch name" });
    expect(branch).toHaveFocus();
    expect(branch).toHaveAttribute("aria-invalid", "true");
  });

  it("captures a file drop anywhere on the modal exactly once", () => {
    const { onAddFiles } = renderModal();
    const task = screen.getByRole("textbox", { name: "Task" });
    const file = new File(["fixture"], "task.txt");
    const dataTransfer = { types: ["Files"], files: [file] };
    fireEvent.dragEnter(task, { dataTransfer });
    expect(screen.getByRole("status")).toHaveTextContent("Drop files here");
    fireEvent.drop(task, { dataTransfer });
    expect(onAddFiles).toHaveBeenCalledExactlyOnceWith([file]);
    expect(screen.queryByText("Drop files here")).toBeNull();
  });

  it("blocks the button and hotkey until browser file reads settle", () => {
    const { onSubmit, update } = renderModal({ filesPending: true });
    expect(screen.getByRole("button", { name: "Spawn" })).toBeDisabled();
    pressSubmit();
    expect(onSubmit).not.toHaveBeenCalled();
    update({ filesPending: false });
    pressSubmit();
    expect(onSubmit).toHaveBeenCalledOnce();
  });

  it("waits for one voice finalization and invokes the latest committed submit callback", async () => {
    let finish!: (successful: boolean) => void;
    const finishRecording = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    const { onSubmit, onClose, update } = renderModal({
      voice: makeVoiceInput({ recording: true, finishRecording }),
    });
    fireEvent.click(screen.getByRole("button", { name: "Spawn" }));
    pressSubmit();
    pressEscape();
    expect(onClose).not.toHaveBeenCalled();
    expect(finishRecording).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
    const latestSubmit = vi.fn();
    await act(async () => {
      update({ voice: makeVoiceInput(), prompt: "Final text", onSubmit: latestSubmit });
      finish(true);
    });
    expect(latestSubmit).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "prevents submission after voice finalization when success=%s and the latest props block",
    async (success) => {
      let finish!: (successful: boolean) => void;
      const finishRecording = () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        });
      const { onSubmit, update } = renderModal({
        voice: makeVoiceInput({ recording: true, finishRecording }),
      });
      pressSubmit();
      await act(async () => {
        update({ voice: makeVoiceInput({ hasRetainedTake: !success }), submitDisabled: success });
        finish(success);
      });
      expect(onSubmit).not.toHaveBeenCalled();
      if (!success) expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
    },
  );

  it("keeps retained voice recovery visible while retrying and never offers an inert dismiss", () => {
    const voice = makeVoiceInput({ hasRetainedTake: true, voiceBusy: "transcribing" });
    renderModal({ voice });
    const alert = within(screen.getByRole("alert"));
    const status = alert.getByRole("status", { name: "Transcribing recording…" });
    expect(status).not.toHaveTextContent(/\S/);
    expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Dismiss voice error" })).toBeNull();
  });

  it("keeps Clear draft disabled until a retained option recording is resolved", () => {
    const onClearDraft = vi.fn();
    const { update } = renderModal({ mode: { ...spawnMode, onClearDraft } });
    const discardRetainedTake = vi.fn(() => {
      vi.mocked(useVoiceInput).mockReturnValue(makeVoiceInput());
      update({});
    });
    vi.mocked(useVoiceInput).mockReturnValue(
      makeVoiceInput({
        hasRetainedTake: true,
        voiceError: "Option dictation failed",
        discardRetainedTake,
      }),
    );
    update({});

    const clearDraft = screen.getByRole("button", { name: "Clear draft" });
    expect(clearDraft).toBeDisabled();
    fireEvent.click(clearDraft);
    expect(onClearDraft).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Discard take" }));
    expect(discardRetainedTake).toHaveBeenCalledOnce();
    expect(clearDraft).toBeEnabled();
    fireEvent.click(clearDraft);
    expect(onClearDraft).toHaveBeenCalledOnce();
  });

  it("keeps quota and cleanup actions available when microphone access is blocked", () => {
    const onClick = vi.fn();
    const { update } = renderModal({
      voice: makeVoiceInput({
        canUseVoice: true,
        voiceBlocked: true,
        voiceError: "Microphone unavailable",
      }),
      error: {
        message: "Quota cooldown",
        onDismiss: vi.fn(),
        action: { label: "Create anyway", onClick, busy: false },
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create anyway" }));
    expect(onClick).toHaveBeenCalledOnce();
    const respawnAnyway = vi.fn();
    update({
      mode: respawnMode,
      error: {
        message: "Active source",
        detail: "The current session will close.",
        onDismiss: vi.fn(),
        action: { label: "Respawn anyway", onClick: respawnAnyway, busy: false },
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Respawn anyway" }));
    expect(respawnAnyway).toHaveBeenCalledOnce();
    update({ error: undefined });
    expect(screen.getByRole("alert")).toHaveTextContent("Microphone unavailable");
    expect(screen.queryByRole("button", { name: "Dismiss voice error" })).toBeNull();
  });

  it("keeps a named submit spinner and disables dismiss and error actions during submission", () => {
    const { onClose } = renderModal({
      submitting: true,
      error: {
        message: "Quota cooldown",
        onDismiss: vi.fn(),
        action: { label: "Create anyway", onClick: vi.fn(), busy: true },
      },
    });
    expect(screen.getByRole("button", { name: "Spawning session" })).toHaveAttribute(
      "aria-busy",
      "true",
    );
    expect(screen.getByRole("button", { name: "Create anyway" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Dismiss spawn error" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Close" })).toBeDisabled();
    pressEscape();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("preserves primary button contrast and uses fully inherited inverse text for the shortcut", () => {
    renderModal();
    const submit = screen.getByRole("button", { name: "Spawn" });
    const hint = screen.getByText(PRIMARY_SUBMIT_HINT);
    const recipeColors = PRIMARY_BUTTON_CLASS.split(/\s+/).filter((name) =>
      /^(?:hover:)?(?:bg|text)-\[var\(--color-/.test(name),
    );
    expect(submit).toHaveClass(...recipeColors);
    expect(submit).toContainElement(hint);
    expect(hint).toHaveAttribute("aria-hidden", "true");
    expect(hint.className).not.toMatch(/opacity-|var\(--color-/);
  });

  it("retains variant source, artifacts and note, with Options only for Desk", () => {
    const { update } = renderModal({
      mode: {
        ...respawnMode,
        sourceLabel: "main",
        artifactSlot: <div>Startup images</div>,
        noteSlot: <div>Pull request warning</div>,
      },
    });
    expect(screen.getByText("main")).toBeVisible();
    expect(screen.getByText("Startup images")).toBeVisible();
    expect(screen.getByText("Pull request warning")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Options" })).toBeNull();
    update({ mode: { ...deskMode, sourceLabel: "main" } });
    expect(screen.getByText("Same checkout")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Spawn project" })).toBeNull();
    expect(within(openOptions()).getByRole("textbox", { name: "branch name" })).toBeVisible();
  });
});
