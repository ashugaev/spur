import {
  act,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
  type RenderOptions,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VersionMenu } from "@/components/VersionMenu";
import { VersionSwitchOverlay } from "@/components/VersionSwitchOverlay";
import { CHECKBOX_CLASS } from "@/design/classes";
import { BackendConnectionProvider, HEARTBEAT_INTERVAL_MS } from "@/lib/backend-connection-context";
import { VersionSwitchProvider } from "@/lib/version-switch-context";

function createTestQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false, staleTime: 0 },
    },
  });
}

function render(ui: ReactElement, options?: RenderOptions) {
  const client = createTestQueryClient();
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <VersionSwitchProvider>{children}</VersionSwitchProvider>
    </QueryClientProvider>
  );
  return rtlRender(ui, { wrapper: Wrapper, ...options });
}

interface SwitchCallRecord {
  body: unknown;
}

interface MockResponse {
  status?: number;
  payload: unknown;
}

interface AutoUpdateCallRecord {
  body: unknown;
}

interface MockResponses {
  info?: MockResponse | (() => MockResponse);
  versions?: MockResponse | (() => MockResponse);
  switch?: { status?: number; payload: unknown };
  onSwitch?: (record: SwitchCallRecord) => void;
  autoUpdate?: { status?: number; payload: unknown };
  onAutoUpdate?: (record: AutoUpdateCallRecord) => void;
  onVersionsFetch?: () => void;
  autoUpdateDelay?: Promise<void>;
}

// A thunk answers each call separately, so one mock can serve a payload that
// changes between polls.
function resolveResponse(
  response: MockResponse | (() => MockResponse) | undefined,
  fallback: MockResponse,
): MockResponse {
  return (typeof response === "function" ? response() : response) ?? fallback;
}

function mockFetch(responses: MockResponses) {
  vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    if (url === "/api/runtime/info") {
      const info = resolveResponse(responses.info, { payload: { version: "1.0.0" } });
      return new Response(JSON.stringify(info.payload), { status: info.status ?? 200 });
    }
    if (url === "/api/runtime/versions") {
      responses.onVersionsFetch?.();
      const versions = resolveResponse(responses.versions, {
        payload: { current: "1.0.0", available: [] },
      });
      return new Response(JSON.stringify(versions.payload), { status: versions.status ?? 200 });
    }
    if (url === "/api/runtime/versions/switch") {
      const rawBody = init?.body;
      let parsedBody: unknown = null;
      if (typeof rawBody === "string") {
        try {
          parsedBody = JSON.parse(rawBody) as unknown;
        } catch {
          parsedBody = null;
        }
      }
      responses.onSwitch?.({ body: parsedBody });
      const switchResponse = responses.switch ?? {
        payload: { accepted: true, version: "1.5.0" },
      };
      return new Response(JSON.stringify(switchResponse.payload), {
        status: switchResponse.status ?? 202,
      });
    }
    if (url === "/api/runtime/auto-update") {
      const rawBody = init?.body;
      let parsedBody: unknown = null;
      if (typeof rawBody === "string") {
        try {
          parsedBody = JSON.parse(rawBody) as unknown;
        } catch {
          parsedBody = null;
        }
      }
      responses.onAutoUpdate?.({ body: parsedBody });
      if (responses.autoUpdateDelay) await responses.autoUpdateDelay;
      const autoUpdateResponse = responses.autoUpdate ?? { payload: { autoUpdate: true } };
      return new Response(JSON.stringify(autoUpdateResponse.payload), {
        status: autoUpdateResponse.status ?? 200,
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
}

describe("VersionMenu", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.sessionStorage.clear();
    Object.defineProperty(window, "location", {
      value: { ...window.location, reload: vi.fn() },
      writable: true,
      configurable: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders the running daemon version on the trigger", async () => {
    mockFetch({
      info: { payload: { version: "1.4.2" } },
      versions: { payload: { current: "1.4.2", available: [] } },
    });

    render(<VersionMenu />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /Show Spur version information/ }),
      ).toHaveTextContent("1.4.2");
    });
  });

  it("opens the dropdown with all available versions on click", async () => {
    mockFetch({
      info: { payload: { version: "1.4.2" } },
      versions: {
        payload: {
          current: "1.4.2",
          available: [
            { tag: "1.4.2", publishedAt: "2026-05-30T00:00:00.000Z" },
            { tag: "1.4.1", publishedAt: "2026-05-20T00:00:00.000Z" },
            { tag: "1.4.0", publishedAt: "2026-05-01T00:00:00.000Z" },
          ],
        },
      },
    });

    render(<VersionMenu />);

    const trigger = await screen.findByRole("button", { name: /Show Spur version information/ });
    fireEvent.click(trigger);

    await waitFor(() => {
      // Label, header and release rows all read the version with its "v".
      expect(screen.getAllByText("v1.4.2").length).toBeGreaterThanOrEqual(2);
      expect(screen.getByText("v1.4.1")).toBeInTheDocument();
      expect(screen.getByText("v1.4.0")).toBeInTheDocument();
    });

    expect(screen.getByText("current")).toBeInTheDocument();
  });

  it("shows the update alert icon when a newer minor release exists", async () => {
    mockFetch({
      info: { payload: { version: "1.4.0" } },
      versions: {
        payload: {
          current: "1.4.0",
          available: [
            { tag: "1.5.0", publishedAt: "2026-06-01T00:00:00.000Z" },
            { tag: "1.4.0", publishedAt: "2026-05-01T00:00:00.000Z" },
          ],
        },
      },
    });

    render(<VersionMenu />);

    await waitFor(() => {
      const icon = screen.getByTestId("version-alert-icon");
      expect(icon).toBeInTheDocument();
      // The design's outline triangle: stroked, never filled.
      expect(icon).toHaveAttribute("fill", "none");
      expect(icon).toHaveAttribute("stroke-width", "2.5");
      expect(icon.getAttribute("class")).toContain("--color-status-attention");
    });
    expect(screen.getByText("v1.4.0")).toHaveAttribute("data-severity", "update");
    expect(
      screen.getByRole("button", { name: /Show Spur version information/ }),
    ).toHaveAccessibleName("Show Spur version information, update available");

    fireEvent.click(screen.getByRole("button", { name: /Show Spur version information/ }));

    await waitFor(() => {
      expect(screen.getByText("latest")).toBeInTheDocument();
    });
  });

  it("escalates the alert icon to the error tone for a major release", async () => {
    mockFetch({
      info: { payload: { version: "1.4.0" } },
      versions: {
        payload: {
          current: "1.4.0",
          available: [
            { tag: "2.0.0", publishedAt: "2026-06-01T00:00:00.000Z" },
            { tag: "1.4.0", publishedAt: "2026-05-01T00:00:00.000Z" },
          ],
        },
      },
    });

    render(<VersionMenu />);

    await waitFor(() => {
      const icon = screen.getByTestId("version-alert-icon");
      expect(icon).toBeInTheDocument();
      expect(icon.getAttribute("class")).toContain("--color-status-error");
    });
    expect(screen.getByText("v1.4.0")).toHaveAttribute("data-severity", "major");
    expect(
      screen.getByRole("button", { name: /Show Spur version information/ }),
    ).toHaveAccessibleName("Show Spur version information, major update available");
  });

  it("keeps the severity triangle when no update failed", async () => {
    mockFetch({
      info: { payload: { version: "1.4.0" } },
      versions: {
        payload: {
          current: "1.4.0",
          available: [
            { tag: "2.0.0", publishedAt: "2026-06-01T00:00:00.000Z" },
            { tag: "1.4.0", publishedAt: "2026-05-01T00:00:00.000Z" },
          ],
        },
      },
    });

    render(<VersionMenu />);

    await waitFor(() => {
      expect(screen.getByTestId("version-alert-icon")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("version-rollback-icon")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Show Spur version information/ }));
    expect(screen.queryByTestId("version-update-failure")).not.toBeInTheDocument();
  });

  describe("rollback notice", () => {
    const AVAILABLE = [
      { tag: "1.5.0", publishedAt: "2026-06-01T00:00:00.000Z" },
      { tag: "1.4.2", publishedAt: "2026-05-30T00:00:00.000Z" },
    ];

    /** The notice box as its two lines: bold title, secondary detail. */
    function noticeLines(notice: HTMLElement): string[] {
      return [...notice.children].map((line) => line.textContent ?? "");
    }

    function mockWithFailure(options: {
      autoUpdate: boolean;
      failureKind: string;
      initiator?: string;
      current?: string;
      available?: Array<{ tag: string; publishedAt: string }>;
    }) {
      const current = options.current ?? "1.4.2";
      mockFetch({
        info: { payload: { version: current } },
        versions: {
          payload: {
            current,
            autoUpdate: options.autoUpdate,
            available: options.available ?? AVAILABLE,
            updateFailure: {
              version: "1.5.0",
              failureKind: options.failureKind,
              initiator: options.initiator ?? "auto",
            },
          },
        },
      });
    }

    it("shows the rollback glyph instead of the severity triangle, and the notice above the version row", async () => {
      mockWithFailure({ autoUpdate: false, failureKind: "rolled_back" });

      render(<VersionMenu />);

      const trigger = await screen.findByRole("button", { name: /Show Spur version information/ });
      await waitFor(() => {
        expect(screen.getByTestId("version-rollback-icon")).toBeInTheDocument();
      });
      // The design's outline counter-clockwise arrow, stroked in the error tone.
      const glyph = screen.getByTestId("version-rollback-icon");
      expect(glyph).toHaveAttribute("fill", "none");
      expect(glyph).toHaveAttribute("stroke-width", "2.5");
      expect(glyph.getAttribute("class")).toContain("--color-status-error");
      expect(screen.queryByTestId("version-alert-icon")).not.toBeInTheDocument();
      expect(screen.getByText("v1.4.2")).toHaveAttribute("data-severity", "update");

      fireEvent.click(trigger);
      const notice = await screen.findByTestId("version-update-failure");
      expect(noticeLines(notice)).toEqual([
        "Update to v1.5.0 failed",
        "An automatic rollback happened. Auto-update paused.",
      ]);
      expect(notice).toHaveAttribute("role", "alert");
      expect(notice.className).toContain("bg-[var(--color-status-error-bg)]");
      expect(notice.firstElementChild!.className).toContain("font-bold");
      expect(notice.lastElementChild!.className).toContain("text-[var(--color-text-secondary)]");
      // Below the Spur/Auto-update header, above the release rows.
      expect(notice.previousElementSibling).toHaveTextContent(/^Spur v1\.4\.2/);
      expect(notice.nextElementSibling?.tagName).toBe("UL");
      expect(screen.getByRole("checkbox", { name: "Auto update" })).not.toBeChecked();
      expect(screen.getByTestId("version-auto-word")).toHaveTextContent("paused");
    });

    it("drops the suspension clause while auto-update is still on", async () => {
      mockWithFailure({ autoUpdate: true, failureKind: "rolled_back" });

      render(<VersionMenu />);

      fireEvent.click(await screen.findByRole("button", { name: /Show Spur version information/ }));
      const notice = await screen.findByTestId("version-update-failure");
      expect(noticeLines(notice)).toEqual([
        "Update to v1.5.0 failed",
        "An automatic rollback happened.",
      ]);
      expect(screen.getByRole("checkbox", { name: "Auto update" })).toBeChecked();
      expect(screen.getByTestId("version-auto-word")).toHaveTextContent("on");
    });

    it("claims no suspension for a manual rollback on a host that never armed Auto", async () => {
      // `autoUpdate` is off by default, so "off" alone proves nothing: this is
      // a `spur update` rollback, and nothing was suspended.
      mockWithFailure({ autoUpdate: false, failureKind: "rolled_back", initiator: "manual" });

      render(<VersionMenu />);

      const trigger = await screen.findByRole("button", { name: /Show Spur version information/ });
      await waitFor(() => {
        expect(screen.getByTestId("version-rollback-icon")).toBeInTheDocument();
      });
      expect(trigger).toHaveAccessibleName("Show Spur version information, update failed");

      fireEvent.click(trigger);
      const notice = await screen.findByTestId("version-update-failure");
      expect(noticeLines(notice)).toEqual([
        "Update to v1.5.0 failed",
        "An automatic rollback happened.",
      ]);
      expect(screen.getByRole("checkbox", { name: "Auto update" })).not.toBeChecked();
      // Off without a suspension reads OFF, never PAUSED.
      expect(screen.getByTestId("version-auto-word")).toHaveTextContent("off");
    });

    it("says the install was not rolled back for install_unhealthy", async () => {
      mockWithFailure({ autoUpdate: false, failureKind: "install_unhealthy" });

      render(<VersionMenu />);

      fireEvent.click(await screen.findByRole("button", { name: /Show Spur version information/ }));
      expect(noticeLines(await screen.findByTestId("version-update-failure"))).toEqual([
        "Update to v1.5.0 failed",
        "Not rolled back. Switch to a working version below. Auto-update paused.",
      ]);
      // The failed release row carries FAILED and keeps Switch.
      const failedRow = screen.getByText("v1.5.0", { selector: "li b" }).closest("li")!;
      expect(within(failedRow).getByText("failed").className).toContain(
        "text-[var(--color-status-error)]",
      );
      expect(within(failedRow).getByRole("button", { name: "Switch Spur to 1.5.0" })).toBeTruthy();
    });

    it("preempts a major severity: one glyph, no aggressive triangle", async () => {
      mockWithFailure({
        autoUpdate: false,
        failureKind: "rolled_back",
        current: "1.4.2",
        available: [
          { tag: "2.0.0", publishedAt: "2026-06-01T00:00:00.000Z" },
          { tag: "1.4.2", publishedAt: "2026-05-30T00:00:00.000Z" },
        ],
      });

      render(<VersionMenu />);

      await waitFor(() => {
        expect(screen.getByTestId("version-rollback-icon")).toBeInTheDocument();
      });
      expect(screen.queryByTestId("version-alert-icon")).not.toBeInTheDocument();
      expect(screen.getByText("v1.4.2")).toHaveAttribute("data-severity", "major");
      expect(
        screen.getByRole("button", { name: /Show Spur version information/ }),
      ).toHaveAccessibleName(
        "Show Spur version information, update failed, auto-update is suspended",
      );
    });

    it("renders the glyph and the notice when there is no newer release at all", async () => {
      // The host installed a broken version that was not rolled back, so it is
      // now running the newest release: severity "none", and the old
      // severity-gated markup rendered nothing here.
      mockWithFailure({
        autoUpdate: false,
        failureKind: "install_unhealthy",
        current: "1.5.0",
        available: [{ tag: "1.5.0", publishedAt: "2026-06-01T00:00:00.000Z" }],
      });

      render(<VersionMenu />);

      const trigger = await screen.findByRole("button", { name: /Show Spur version information/ });
      await waitFor(() => {
        expect(screen.getByTestId("version-rollback-icon")).toBeInTheDocument();
      });
      const label = screen.getByText("v1.5.0");
      expect(label).toHaveAttribute("data-severity", "none");
      expect(label.className).toContain("font-bold");
      expect(label.className).toContain("--color-status-error");

      fireEvent.click(trigger);
      expect(await screen.findByTestId("version-update-failure")).toBeInTheDocument();
    });

    it("never claims a suspension that is not in effect", async () => {
      mockWithFailure({ autoUpdate: true, failureKind: "install_unhealthy" });

      render(<VersionMenu />);

      await waitFor(() => {
        expect(
          screen.getByRole("button", { name: /Show Spur version information/ }),
        ).toHaveAccessibleName("Show Spur version information, update failed");
      });
    });

    it("rejects a payload whose failureKind is not one of the four kinds", async () => {
      mockWithFailure({ autoUpdate: false, failureKind: "install_failed" });

      render(<VersionMenu />);

      await waitFor(() => {
        expect(
          screen.getByRole("button", { name: /Show Spur version information/ }),
        ).toHaveTextContent("1.4.2");
      });
      expect(screen.queryByTestId("version-rollback-icon")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /Show Spur version information/ }));
      expect(screen.queryByTestId("version-update-failure")).not.toBeInTheDocument();
    });

    it.each([
      "rolled_back",
      "install_unhealthy",
      "interrupted_unknown",
      "restart_skipped",
    ] as const)("renders the %s notice title in the secondary text tone", async (failureKind) => {
      mockWithFailure({ autoUpdate: false, failureKind });
      render(<VersionMenu />);
      fireEvent.click(await screen.findByRole("button", { name: /Show Spur version information/ }));
      const notice = await screen.findByTestId("version-update-failure");
      expect(notice.querySelector("b")).toHaveClass("text-[var(--color-text-secondary)]");
    });

    it("renders an interrupted_unknown payload instead of rejecting it (A10)", async () => {
      // An unrecognised failureKind used to fail isRuntimeVersionsResponse and
      // throw, killing the version label and the Auto checkbox along with the
      // notice. This kind must not do that.
      mockWithFailure({ autoUpdate: false, failureKind: "interrupted_unknown" });

      render(<VersionMenu />);

      const trigger = await screen.findByRole("button", { name: /Show Spur version information/ });
      expect(await screen.findByText("v1.4.2")).toBeInTheDocument();

      fireEvent.click(trigger);
      const notice = await screen.findByTestId("version-update-failure");
      expect(noticeLines(notice)).toEqual([
        "Update to v1.5.0 interrupted",
        "The host may have changed. Switch to a known version below. Auto-update paused.",
      ]);
      expect(screen.getByRole("checkbox", { name: "Auto update" })).toBeInTheDocument();
    });

    it("keeps Auto off without claiming suspension when an automatic install only needs restart", async () => {
      mockWithFailure({ autoUpdate: false, failureKind: "restart_skipped" });
      render(<VersionMenu />);
      fireEvent.click(await screen.findByRole("button", { name: /Show Spur version information/ }));
      expect(screen.getByRole("checkbox", { name: "Auto update" })).not.toBeChecked();
      expect(screen.getByTestId("version-auto-word")).toHaveTextContent("off");
      expect(screen.getByTestId("version-update-failure")).not.toHaveTextContent(/paused/i);
    });

    it("asks for a restart when an install succeeded but the services were not restarted (A9)", async () => {
      mockWithFailure({ autoUpdate: true, failureKind: "restart_skipped" });

      render(<VersionMenu />);

      const trigger = await screen.findByRole("button", { name: /Show Spur version information/ });
      // An install that only needs a restart is attention, not a failure: no rollback glyph.
      await waitFor(() => {
        expect(screen.getByTestId("version-alert-icon")).toBeInTheDocument();
      });
      expect(screen.queryByTestId("version-rollback-icon")).not.toBeInTheDocument();
      expect(screen.getByText("v1.4.2").className).toContain("--color-status-attention");
      expect(trigger).toHaveAccessibleName(
        "Show Spur version information, update installed, restart required",
      );

      fireEvent.click(trigger);
      const notice = await screen.findByTestId("version-update-failure");
      expect(noticeLines(notice)).toEqual([
        "v1.5.0 installed, restart required",
        "Services were not restarted. Restart Spur to finish.",
      ]);
      expect(notice.className).toContain("bg-[var(--color-status-attention-bg)]");
      expect(screen.getByRole("checkbox", { name: "Auto update" })).toBeChecked();
      // The installed release carries INSTALLED and no Switch.
      const installedRow = screen.getByText("v1.5.0", { selector: "li b" }).closest("li")!;
      expect(within(installedRow).getByText("installed")).toBeInTheDocument();
      expect(within(installedRow).queryByRole("button")).toBeNull();
    });

    it("picks up a daemon-side disarm and the notice on the next poll, with no reload", async () => {
      let versionsFetchCount = 0;
      mockFetch({
        info: { payload: { version: "1.4.2" } },
        // The second poll is the daemon answering after it disarmed itself.
        versions: () => {
          versionsFetchCount += 1;
          const failed = versionsFetchCount > 1;
          return {
            payload: {
              current: "1.4.2",
              autoUpdate: !failed,
              available: AVAILABLE,
              ...(failed
                ? {
                    updateFailure: {
                      version: "1.5.0",
                      failureKind: "rolled_back",
                      initiator: "auto",
                    },
                  }
                : {}),
            },
          };
        },
      });

      vi.useFakeTimers({ shouldAdvanceTime: true });
      render(<VersionMenu />);
      fireEvent.click(await screen.findByRole("button", { name: /Show Spur version information/ }));
      expect(await screen.findByRole("checkbox", { name: "Auto update" })).toBeChecked();
      expect(screen.queryByTestId("version-update-failure")).not.toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });

      await waitFor(() => {
        expect(screen.getByTestId("version-rollback-icon")).toBeInTheDocument();
      });
      expect(screen.getByRole("checkbox", { name: "Auto update" })).not.toBeChecked();
      expect(await screen.findByTestId("version-update-failure")).toBeInTheDocument();
      expect(window.location.reload).not.toHaveBeenCalled();
      expect(versionsFetchCount).toBe(2);
    });

    it("drops the notice the moment Auto is re-enabled, without waiting for a poll", async () => {
      let versionsFetchCount = 0;
      mockFetch({
        info: { payload: { version: "1.4.2" } },
        versions: {
          payload: {
            current: "1.4.2",
            autoUpdate: false,
            available: AVAILABLE,
            updateFailure: { version: "1.5.0", failureKind: "rolled_back", initiator: "auto" },
          },
        },
        autoUpdate: { payload: { autoUpdate: true } },
        onVersionsFetch: () => {
          versionsFetchCount += 1;
        },
      });

      render(<VersionMenu />);
      fireEvent.click(await screen.findByRole("button", { name: /Show Spur version information/ }));
      await screen.findByTestId("version-update-failure");

      fireEvent.click(screen.getByRole("checkbox", { name: "Auto update" }));

      await waitFor(() => {
        expect(screen.queryByTestId("version-update-failure")).not.toBeInTheDocument();
      });
      expect(screen.queryByTestId("version-rollback-icon")).not.toBeInTheDocument();
      expect(screen.getByRole("checkbox", { name: "Auto update" })).toBeChecked();
      expect(versionsFetchCount).toBe(1);
    });

    it("does not drop a restart_skipped notice when Auto is re-enabled, unlike a rollback notice", async () => {
      // Re-enabling Auto only clears a `failed` record server-side
      // (clearFailedDeploySwitchRecord never touches a `succeeded` one); a
      // restart_skipped notice rides a `succeeded` record and must survive
      // the optimistic write, or it flickers off until the next 60s poll.
      let versionsFetchCount = 0;
      mockFetch({
        info: { payload: { version: "1.4.2" } },
        versions: {
          payload: {
            current: "1.4.2",
            autoUpdate: false,
            available: AVAILABLE,
            updateFailure: { version: "1.5.0", failureKind: "restart_skipped", initiator: "auto" },
          },
        },
        autoUpdate: { payload: { autoUpdate: true } },
        onVersionsFetch: () => {
          versionsFetchCount += 1;
        },
      });

      render(<VersionMenu />);
      fireEvent.click(await screen.findByRole("button", { name: /Show Spur version information/ }));
      await screen.findByTestId("version-update-failure");

      fireEvent.click(screen.getByRole("checkbox", { name: "Auto update" }));

      await waitFor(() => {
        expect(screen.getByRole("checkbox", { name: "Auto update" })).toBeChecked();
      });
      expect(screen.getByTestId("version-update-failure")).toBeInTheDocument();
      expect(screen.getByTestId("version-alert-icon")).toBeInTheDocument();
      expect(versionsFetchCount).toBe(1);
    });

    it("keeps the notice when Auto is switched off, which the daemon does not treat as an answer", async () => {
      // Unchecking is not the operator answering the rollback: the daemon keeps
      // the record (server-auto-update.test.ts "enabled false leaves the same
      // record alone"), so the UI must not hide it either.
      mockFetch({
        info: { payload: { version: "1.4.2" } },
        versions: {
          payload: {
            current: "1.4.2",
            autoUpdate: true,
            available: AVAILABLE,
            updateFailure: { version: "1.5.0", failureKind: "rolled_back", initiator: "auto" },
          },
        },
        autoUpdate: { payload: { autoUpdate: false } },
      });

      render(<VersionMenu />);
      fireEvent.click(await screen.findByRole("button", { name: /Show Spur version information/ }));
      await screen.findByTestId("version-update-failure");

      fireEvent.click(screen.getByRole("checkbox", { name: "Auto update" }));

      await waitFor(() => {
        expect(screen.getByRole("checkbox", { name: "Auto update" })).not.toBeChecked();
      });
      expect(screen.getByTestId("version-update-failure")).toBeInTheDocument();
      expect(screen.getByTestId("version-rollback-icon")).toBeInTheDocument();
    });

    it("says why when the Auto write is refused, instead of just snapping the box back", async () => {
      let releaseAutoUpdate = () => {};
      const autoUpdateDelay = new Promise<void>((resolve) => {
        releaseAutoUpdate = resolve;
      });
      mockFetch({
        info: { payload: { version: "1.4.2" } },
        versions: {
          payload: {
            current: "1.4.2",
            autoUpdate: false,
            available: AVAILABLE,
            updateFailure: { version: "1.5.0", failureKind: "rolled_back", initiator: "auto" },
          },
        },
        autoUpdate: { status: 409, payload: { error: "config changed on disk" } },
        autoUpdateDelay,
      });

      render(
        <>
          <VersionMenu />
          <button type="button">Outside</button>
        </>,
      );
      const trigger = await screen.findByRole("button", { name: /Show Spur version information/ });
      fireEvent.click(trigger);
      await screen.findByTestId("version-update-failure");

      const checkbox = screen.getByRole("checkbox", { name: "Auto update" });
      try {
        checkbox.focus();
        expect(checkbox).toHaveFocus();
        fireEvent.click(checkbox);
        await waitFor(() => expect(checkbox).toHaveAttribute("aria-disabled", "true"));
        expect(checkbox).toBeVisible();
        expect(checkbox).toHaveFocus();
      } finally {
        releaseAutoUpdate();
      }

      const error = await screen.findByTestId("version-auto-update-error");
      expect(error).toHaveTextContent("config changed on disk");
      expect(error).toHaveAttribute("role", "alert");
      expect(error.className.split(" ")).toEqual(
        expect.arrayContaining([
          "border",
          "border-[var(--color-status-error-border)]",
          "bg-[var(--color-status-error-bg)]",
          "text-[var(--color-status-error)]",
          "px-2",
          "py-1.5",
        ]),
      );
      // The box tracks the server, so the notice it failed to clear stays.
      expect(checkbox).not.toHaveAttribute("aria-disabled");
      expect(checkbox).not.toBeChecked();
      expect(screen.getByTestId("version-update-failure")).toBeInTheDocument();

      act(() => screen.getByRole("button", { name: "Outside" }).focus());
      expect(screen.queryByRole("checkbox", { name: "Auto update" })).not.toBeInTheDocument();
    });

    it("drops the notice and the armed flag on an accepted switch, which never re-arms auto-update", async () => {
      // No VersionSwitchProvider on purpose: the context default keeps the
      // phase idle, so the popover can be reopened straight after the mutation
      // and the cache write is observable without the 90s poll-exhaustion
      // detour. The blocking overlay is a separate surface, unchanged here.
      // The versions mock stays armed while the switch response reports the
      // daemon's disarm, and `versionsFetchCount` stays at 1 — so an unchecked
      // box and a gone notice can only come from the cache write.
      const autoUpdateCalls: unknown[] = [];
      let versionsFetchCount = 0;
      mockFetch({
        info: { payload: { version: "1.4.2" } },
        versions: {
          payload: {
            current: "1.4.2",
            autoUpdate: true,
            available: AVAILABLE,
            updateFailure: { version: "1.5.0", failureKind: "rolled_back", initiator: "auto" },
          },
        },
        switch: { status: 202, payload: { accepted: true, version: "1.5.0", autoUpdate: false } },
        onAutoUpdate: (record) => autoUpdateCalls.push(record.body),
        onVersionsFetch: () => {
          versionsFetchCount += 1;
        },
      });

      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, staleTime: 0 } },
      });
      rtlRender(<VersionMenu />, {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      });

      fireEvent.click(await screen.findByRole("button", { name: /Show Spur version information/ }));
      await screen.findByTestId("version-update-failure");
      fireEvent.click(screen.getByTestId("switch-version-1.5.0"));
      fireEvent.click(await screen.findByRole("button", { name: "Switch", exact: true }));

      await waitFor(() => {
        expect(screen.queryByTestId("version-rollback-icon")).not.toBeInTheDocument();
      });
      fireEvent.click(screen.getByRole("button", { name: /Show Spur version information/ }));
      expect(screen.queryByTestId("version-update-failure")).not.toBeInTheDocument();
      expect(screen.getByRole("checkbox", { name: "Auto update" })).not.toBeChecked();
      expect(autoUpdateCalls).toEqual([]);
      expect(versionsFetchCount).toBe(1);
    });
  });

  it("renders the empty state when no releases are available", async () => {
    mockFetch({
      info: { payload: { version: "1.0.0" } },
      versions: { payload: { current: "1.0.0", available: [] } },
    });

    render(<VersionMenu />);

    const trigger = await screen.findByRole("button", { name: /Show Spur version information/ });
    fireEvent.click(trigger);

    await waitFor(() => {
      expect(screen.getByText("No releases available")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("version-alert-icon")).not.toBeInTheDocument();
  });

  it("falls back to dev when info request fails", async () => {
    mockFetch({
      info: { status: 502, payload: { error: "daemon offline" } },
      versions: { payload: { current: "", available: [] } },
    });

    render(<VersionMenu />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /Show Spur version information/ }),
      ).toHaveTextContent("dev");
    });
  });

  it("shows a Switch button only on non-current rows", async () => {
    mockFetch({
      info: { payload: { version: "1.4.2" } },
      versions: {
        payload: {
          current: "1.4.2",
          available: [
            { tag: "1.5.0", publishedAt: "2026-06-01T00:00:00.000Z" },
            { tag: "1.4.2", publishedAt: "2026-05-30T00:00:00.000Z" },
            { tag: "1.4.0", publishedAt: "2026-05-01T00:00:00.000Z" },
          ],
        },
      },
    });

    render(<VersionMenu />);
    fireEvent.click(await screen.findByRole("button", { name: /Show Spur version information/ }));

    await waitFor(() => {
      expect(screen.getByTestId("switch-version-1.5.0")).toBeInTheDocument();
    });
    expect(screen.getByTestId("switch-version-1.4.0")).toBeInTheDocument();
    expect(screen.queryByTestId("switch-version-1.4.2")).not.toBeInTheDocument();
  });

  it("opens the confirm dialog and posts a switch on confirm", async () => {
    const switchCalls: SwitchCallRecord[] = [];
    mockFetch({
      info: { payload: { version: "1.4.2" } },
      versions: {
        payload: {
          current: "1.4.2",
          available: [
            { tag: "1.5.0", publishedAt: "2026-06-01T00:00:00.000Z" },
            { tag: "1.4.2", publishedAt: "2026-05-30T00:00:00.000Z" },
          ],
        },
      },
      switch: { status: 202, payload: { accepted: true, version: "1.5.0" } },
      onSwitch: (record) => switchCalls.push(record),
    });

    render(<VersionMenu />);
    fireEvent.click(await screen.findByRole("button", { name: /Show Spur version information/ }));
    fireEvent.click(await screen.findByTestId("switch-version-1.5.0"));

    await screen.findByRole("dialog", { name: "Switch Spur version" });
    fireEvent.click(screen.getByRole("button", { name: "Switch" }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Switch Spur version" })).not.toBeInTheDocument();
    });
    expect(switchCalls).toEqual([{ body: { version: "1.5.0" } }]);
  });

  it("confirms the switch once the daemon reports the target version", async () => {
    let liveVersion = "1.4.2";
    mockFetch({
      info: () => ({ payload: { version: liveVersion } }),
      versions: {
        payload: {
          current: "1.4.2",
          available: [
            { tag: "1.5.0", publishedAt: "2026-06-01T00:00:00.000Z" },
            { tag: "1.4.2", publishedAt: "2026-05-30T00:00:00.000Z" },
          ],
        },
      },
      switch: { status: 202, payload: { accepted: true, version: "1.5.0" } },
    });

    render(<VersionMenu />);
    fireEvent.click(await screen.findByRole("button", { name: /Show Spur version information/ }));
    fireEvent.click(await screen.findByTestId("switch-version-1.5.0"));
    await screen.findByRole("dialog", { name: "Switch Spur version" });

    // Fake timers from here so the confirmation poll interval is controllable.
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Switch" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });

    expect(screen.queryByTestId("switch-version-1.5.0")).not.toBeInTheDocument();

    liveVersion = "1.5.0";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });

    expect(window.location.reload).toHaveBeenCalledTimes(1);
  });

  it("reports a failed switch when the daemon never comes back on the target version", async () => {
    mockFetch({
      info: { payload: { version: "1.4.2" } },
      versions: {
        payload: {
          current: "1.4.2",
          available: [
            { tag: "1.5.0", publishedAt: "2026-06-01T00:00:00.000Z" },
            { tag: "1.4.2", publishedAt: "2026-05-30T00:00:00.000Z" },
          ],
        },
      },
      switch: { status: 202, payload: { accepted: true, version: "1.5.0" } },
    });

    render(<VersionMenu />);
    fireEvent.click(await screen.findByRole("button", { name: /Show Spur version information/ }));
    fireEvent.click(await screen.findByTestId("switch-version-1.5.0"));
    await screen.findByRole("dialog", { name: "Switch Spur version" });

    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Switch" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000 * 30 + 100);
    });

    expect(window.location.reload).not.toHaveBeenCalled();
  });

  it("renders the registry-unreachable error from a 503 switch response", async () => {
    mockFetch({
      info: { payload: { version: "1.4.2" } },
      versions: {
        payload: {
          current: "1.4.2",
          available: [
            { tag: "1.5.0", publishedAt: "2026-06-01T00:00:00.000Z" },
            { tag: "1.4.2", publishedAt: "2026-05-30T00:00:00.000Z" },
          ],
        },
      },
      switch: { status: 503, payload: { error: "npm registry unreachable" } },
    });

    render(<VersionMenu />);
    fireEvent.click(await screen.findByRole("button", { name: /Show Spur version information/ }));
    fireEvent.click(await screen.findByTestId("switch-version-1.5.0"));
    fireEvent.click(await screen.findByRole("button", { name: "Switch" }));

    await waitFor(() => {
      expect(screen.getByTestId("switch-version-error")).toHaveTextContent(
        /npm registry unreachable/,
      );
    });
  });

  it("renders the source-checkout error from a 409 switch response", async () => {
    mockFetch({
      info: { payload: { version: "1.4.2" } },
      versions: {
        payload: {
          current: "1.4.2",
          available: [
            { tag: "1.5.0", publishedAt: "2026-06-01T00:00:00.000Z" },
            { tag: "1.4.2", publishedAt: "2026-05-30T00:00:00.000Z" },
          ],
        },
      },
      switch: { status: 409, payload: { error: "running from source checkout" } },
    });

    render(<VersionMenu />);
    fireEvent.click(await screen.findByRole("button", { name: /Show Spur version information/ }));
    fireEvent.click(await screen.findByTestId("switch-version-1.5.0"));
    fireEvent.click(await screen.findByRole("button", { name: "Switch" }));

    await waitFor(() => {
      expect(screen.getByTestId("switch-version-error")).toHaveTextContent(
        /running from a source checkout/,
      );
    });
    expect(screen.getByRole("dialog", { name: "Switch Spur version" })).toBeInTheDocument();
  });

  it("renders the validated active target from an in-progress 409 response", async () => {
    mockFetch({
      info: { payload: { version: "1.4.2" } },
      versions: {
        payload: {
          current: "1.4.2",
          available: [{ tag: "1.5.0", publishedAt: "2026-06-01T00:00:00.000Z" }],
        },
      },
      switch: {
        status: 409,
        payload: {
          error: "deploy switch already in progress for 1.4.9",
          inProgress: true,
          version: "1.4.9",
        },
      },
    });

    render(<VersionMenu />);
    fireEvent.click(await screen.findByRole("button", { name: /Show Spur version information/ }));
    fireEvent.click(await screen.findByTestId("switch-version-1.5.0"));
    fireEvent.click(await screen.findByRole("button", { name: "Switch" }));

    await waitFor(() => {
      expect(screen.getByTestId("switch-version-error")).toHaveTextContent(
        "Update to 1.4.9 is already in progress.",
      );
    });
  });

  it("renders the Auto checkbox unchecked and dimmed by default", async () => {
    mockFetch({
      info: { payload: { version: "1.4.2" } },
      versions: { payload: { current: "1.4.2", available: [], autoUpdate: false } },
    });

    render(<VersionMenu />);
    fireEvent.click(await screen.findByRole("button", { name: /Show Spur version information/ }));

    const checkbox = await screen.findByRole("checkbox", { name: "Auto update" });
    expect(checkbox).not.toBeChecked();
    // The DS square, drawn large (16px) in the phone sheet.
    expect(checkbox).toHaveClass(...CHECKBOX_CLASS.split(" "), "max-sm:h-4", "max-sm:w-4");
    expect(checkbox.closest("label")).toHaveTextContent(/^Auto-updateoff$/);
    expect(screen.getByTestId("version-auto-word")).toHaveClass(
      "text-[var(--color-text-tertiary)]",
    );
  });

  it("renders the Auto checkbox checked with a ready ON word when on", async () => {
    mockFetch({
      info: { payload: { version: "1.4.2" } },
      versions: { payload: { current: "1.4.2", available: [], autoUpdate: true } },
    });

    render(<VersionMenu />);
    fireEvent.click(await screen.findByRole("button", { name: /Show Spur version information/ }));

    const checkbox = await screen.findByRole("checkbox", { name: "Auto update" });
    expect(checkbox).toBeChecked();
    const word = screen.getByTestId("version-auto-word");
    expect(word).toHaveTextContent("on");
    expect(word).toHaveClass("font-bold");
    expect(word).toHaveClass("text-[var(--color-status-ready)]");
  });

  it.each([
    ["none", { available: [] }, "font-normal", "--color-text-tertiary", null],
    [
      "update",
      { available: [{ tag: "1.5.0", publishedAt: "2026-06-01T00:00:00.000Z" }] },
      "font-bold",
      "--color-status-attention",
      "version-alert-icon",
    ],
    [
      "rolled_back",
      {
        available: [],
        updateFailure: { version: "1.5.0", failureKind: "rolled_back", initiator: "manual" },
      },
      "font-bold",
      "--color-status-error",
      "version-rollback-icon",
    ],
    [
      "restart_skipped",
      {
        available: [],
        updateFailure: { version: "1.5.0", failureKind: "restart_skipped", initiator: "manual" },
      },
      "font-bold",
      "--color-status-attention",
      "version-alert-icon",
    ],
  ] as const)("trigger tone per failure kind: %s", async (_kind, extra, weight, color, icon) => {
    mockFetch({
      info: { payload: { version: "1.4.2" } },
      versions: { payload: { current: "1.4.2", autoUpdate: false, ...extra } },
    });
    render(<VersionMenu />);
    if (icon) await screen.findByTestId(icon);
    const label = await screen.findByText("v1.4.2");
    await waitFor(() => expect(label.className).toContain(weight));
    expect(label.className).toContain(color);
    expect(label.className).toContain("truncate");
  });

  it("renders the Auto checkbox unchecked when the field is absent from the payload", async () => {
    mockFetch({
      info: { payload: { version: "1.4.2" } },
      versions: { payload: { current: "1.4.2", available: [] } },
    });

    render(<VersionMenu />);
    fireEvent.click(await screen.findByRole("button", { name: /Show Spur version information/ }));

    const checkbox = await screen.findByRole("checkbox", { name: "Auto update" });
    expect(checkbox).not.toBeChecked();
  });

  it("carries a non-empty tooltip on the Auto label", async () => {
    mockFetch({
      info: { payload: { version: "1.4.2" } },
      versions: { payload: { current: "1.4.2", available: [], autoUpdate: false } },
    });

    render(<VersionMenu />);
    fireEvent.click(await screen.findByRole("button", { name: /Show Spur version information/ }));

    const checkbox = await screen.findByRole("checkbox", { name: "Auto update" });
    const label = checkbox.closest("label");
    expect(label?.getAttribute("title")).toBeTruthy();
  });

  it("toggling posts enabled and settles on the server-confirmed value", async () => {
    const autoUpdateCalls: AutoUpdateCallRecord[] = [];
    mockFetch({
      info: { payload: { version: "1.4.2" } },
      versions: { payload: { current: "1.4.2", available: [], autoUpdate: false } },
      autoUpdate: { payload: { autoUpdate: true } },
      onAutoUpdate: (record) => autoUpdateCalls.push(record),
    });

    render(<VersionMenu />);
    fireEvent.click(await screen.findByRole("button", { name: /Show Spur version information/ }));
    const checkbox = await screen.findByRole("checkbox", { name: "Auto update" });
    fireEvent.click(checkbox);

    await waitFor(() => {
      expect(checkbox).toBeChecked();
    });
    expect(autoUpdateCalls).toEqual([{ body: { enabled: true } }]);
  });

  it("dims each part of the Auto control once while the toggle request is in flight", async () => {
    const autoUpdateCalls: AutoUpdateCallRecord[] = [];
    let releaseAutoUpdate: (() => void) | undefined;
    const autoUpdateDelay = new Promise<void>((resolve) => {
      releaseAutoUpdate = resolve;
    });
    mockFetch({
      info: { payload: { version: "1.4.2" } },
      versions: { payload: { current: "1.4.2", available: [], autoUpdate: false } },
      autoUpdate: { payload: { autoUpdate: true } },
      autoUpdateDelay,
      onAutoUpdate: (record) => autoUpdateCalls.push(record),
    });

    render(<VersionMenu />);
    fireEvent.click(await screen.findByRole("button", { name: /Show Spur version information/ }));
    const checkbox = await screen.findByRole("checkbox", { name: "Auto update" });
    checkbox.focus();
    fireEvent.click(checkbox);

    await waitFor(() => {
      expect(checkbox).toHaveAttribute("aria-disabled", "true");
    });
    expect(checkbox).toHaveFocus();
    fireEvent.click(checkbox);
    expect(autoUpdateCalls).toEqual([{ body: { enabled: true } }]);
    const label = checkbox.closest("label");
    const words = screen.getByTestId("version-auto-word").parentElement;
    expect(label?.className).toContain("cursor-not-allowed");
    expect(label?.className).not.toContain("opacity-50");
    expect(words?.className).toContain("opacity-50");
    expect(checkbox.className).toContain("aria-disabled:opacity-50");
    expect(label?.className).not.toContain("cursor-pointer");

    releaseAutoUpdate?.();
    await waitFor(() => {
      expect(checkbox).not.toHaveAttribute("aria-disabled");
    });
    expect(autoUpdateCalls).toEqual([{ body: { enabled: true } }]);
    expect(label?.className).toContain("cursor-pointer");
    expect(label?.className).not.toContain("opacity-50");
    expect(words?.className).not.toContain("opacity-50");
  });

  it("leaves the box at the previous server value on a failed toggle", async () => {
    mockFetch({
      info: { payload: { version: "1.4.2" } },
      versions: { payload: { current: "1.4.2", available: [], autoUpdate: false } },
      autoUpdate: { status: 409, payload: { error: "config changed on disk" } },
    });

    render(<VersionMenu />);
    fireEvent.click(await screen.findByRole("button", { name: /Show Spur version information/ }));
    const checkbox = await screen.findByRole("checkbox", { name: "Auto update" });
    fireEvent.click(checkbox);

    await waitFor(() => {
      expect(checkbox).not.toHaveAttribute("aria-disabled");
    });
    expect(checkbox).not.toBeChecked();
  });

  it("shows the auto-update disarm sentence in the confirm dialog when Auto is on", async () => {
    mockFetch({
      info: { payload: { version: "1.4.2" } },
      versions: {
        payload: {
          current: "1.4.2",
          autoUpdate: true,
          available: [
            { tag: "1.5.0", publishedAt: "2026-06-01T00:00:00.000Z" },
            { tag: "1.4.2", publishedAt: "2026-05-30T00:00:00.000Z" },
          ],
        },
      },
    });

    render(<VersionMenu />);
    fireEvent.click(await screen.findByRole("button", { name: /Show Spur version information/ }));
    fireEvent.click(await screen.findByTestId("switch-version-1.5.0"));

    const dialog = await screen.findByRole("dialog", { name: "Switch Spur version" });
    expect(dialog).toHaveTextContent("Auto update will be turned off.");
  });

  it("omits the auto-update disarm sentence when Auto is off", async () => {
    mockFetch({
      info: { payload: { version: "1.4.2" } },
      versions: {
        payload: {
          current: "1.4.2",
          autoUpdate: false,
          available: [
            { tag: "1.5.0", publishedAt: "2026-06-01T00:00:00.000Z" },
            { tag: "1.4.2", publishedAt: "2026-05-30T00:00:00.000Z" },
          ],
        },
      },
    });

    render(<VersionMenu />);
    fireEvent.click(await screen.findByRole("button", { name: /Show Spur version information/ }));
    fireEvent.click(await screen.findByTestId("switch-version-1.5.0"));

    const dialog = await screen.findByRole("dialog", { name: "Switch Spur version" });
    expect(dialog).not.toHaveTextContent("Auto update will be turned off.");
  });

  it("reads the box unchecked on the next popover open after the poll-exhaustion failure path", async () => {
    // AC 8: the confirmed (reload) path is the only one that actually
    // refetches — jsdom stubs window.location.reload, so it cannot be
    // observed here. The poll-exhaustion path is the one testable case with
    // no reload: it leaves switchPhase at "failed", dismissed explicitly via
    // the blocking overlay's Dismiss button, at which point the popover can
    // reopen and must read the disarmed value. The 30 x 3s poll outlives the
    // 60s refetch interval, so the daemon answers here as it really does after
    // an accepted switch: already disarmed. The optimistic cache write is
    // covered where it is observable, in "drops the notice on an accepted
    // switch, which never re-arms auto-update".
    let versionsFetchCount = 0;
    mockFetch({
      info: { payload: { version: "1.4.2" } },
      versions: {
        payload: {
          current: "1.4.2",
          autoUpdate: false,
          available: [
            { tag: "1.5.0", publishedAt: "2026-06-01T00:00:00.000Z" },
            { tag: "1.4.2", publishedAt: "2026-05-30T00:00:00.000Z" },
          ],
        },
      },
      switch: { status: 202, payload: { accepted: true, version: "1.5.0", autoUpdate: false } },
      onVersionsFetch: () => {
        versionsFetchCount += 1;
      },
    });

    render(
      <>
        <VersionMenu />
        <VersionSwitchOverlay />
      </>,
    );
    fireEvent.click(await screen.findByRole("button", { name: /Show Spur version information/ }));
    expect(versionsFetchCount).toBe(1);

    fireEvent.click(await screen.findByTestId("switch-version-1.5.0"));
    await screen.findByRole("dialog", { name: "Switch Spur version" });

    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Switch" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000 * 30 + 100);
    });
    vi.useRealTimers();

    await screen.findByText("Updating Spur failed");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));

    fireEvent.click(screen.getByRole("button", { name: /Show Spur version information/ }));
    const checkbox = await screen.findByRole("checkbox", { name: "Auto update" });
    expect(checkbox).not.toBeChecked();
    // Exactly the mount fetch plus one 60s poll tick inside the 90s wait: the
    // footer never unmounts, so this interval is the only thing that keeps the
    // box and the notice honest without a reload. Exact, so a future
    // staleTime/refetchOnMount change that starts a refetch storm shows up here.
    expect(versionsFetchCount).toBe(2);
  });
});

describe("live version from the heartbeat", () => {
  // Scoped to this block on purpose: the shared render() at the top of this
  // file stays untouched so no existing test gains a heartbeat.
  function renderWithHeartbeat(ui: ReactElement) {
    const client = createTestQueryClient();
    const Wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <VersionSwitchProvider>
          <BackendConnectionProvider>{children}</BackendConnectionProvider>
        </VersionSwitchProvider>
      </QueryClientProvider>
    );
    return rtlRender(ui, { wrapper: Wrapper });
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    window.sessionStorage.clear();
    Object.defineProperty(window, "location", {
      value: { ...window.location, reload: vi.fn() },
      writable: true,
      configurable: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("acknowledges only changed heartbeat versions while keeping the trigger mounted", async () => {
    let daemonVersion = "1.4.0";
    let infoFetches = 0;
    let versionsFetches = 0;
    mockFetch({
      info: () => {
        infoFetches += 1;
        return { payload: { version: daemonVersion } };
      },
      versions: () => ({ payload: { current: daemonVersion, available: [] } }),
      onVersionsFetch: () => {
        versionsFetches += 1;
      },
    });

    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderWithHeartbeat(<VersionMenu />);
    const trigger = await screen.findByRole("button", { name: /Show Spur version information/ });
    await waitFor(() => expect(trigger).toHaveTextContent("1.4.0"));
    const initialLabel = trigger.querySelector("span");
    expect(initialLabel).not.toBeNull();
    expect(initialLabel).toHaveClass("max-w-[24ch]", "truncate");
    expect(initialLabel).not.toHaveClass("w-[21ch]");
    expect(initialLabel).not.toHaveClass("text-center");
    expect(initialLabel).toHaveAttribute("title", "1.4.0");
    expect(initialLabel).not.toHaveClass(
      "motion-safe:animate-pulse",
      "motion-safe:[animation-duration:800ms]",
      "motion-safe:[animation-iteration-count:1]",
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
    });
    await waitFor(() => expect(trigger).toHaveTextContent("1.4.0"));
    expect(trigger.querySelector("span")).toBe(initialLabel);

    daemonVersion = "9.9.9-alpha";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
    });
    await waitFor(() => expect(trigger).toHaveTextContent("9.9.9-alpha"));
    const changedLabel = trigger.querySelector("span");
    expect(changedLabel).not.toBe(initialLabel);
    expect(changedLabel).toHaveAttribute("title", "9.9.9-alpha");
    expect(changedLabel).toHaveClass(
      "motion-safe:animate-pulse",
      "motion-safe:[animation-duration:800ms]",
      "motion-safe:[animation-iteration-count:1]",
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
    });
    await waitFor(() => expect(trigger).toHaveTextContent("9.9.9-alpha"));
    expect(trigger.querySelector("span")).toBe(changedLabel);

    expect(window.location.reload).not.toHaveBeenCalled();
    // The 60s versions poll never fired inside three 5s heartbeats, so the new
    // label can only have come from the heartbeat.
    expect(versionsFetches).toBe(1);
    // infoQuery mount + provider mount probe + exactly three heartbeats: pins
    // "no second poller" on the info endpoint.
    expect(infoFetches).toBe(5);
  });

  it("keeps the popover header, the severity glyph and the current row on the heartbeat version", async () => {
    let daemonVersion = "1.4.2";
    mockFetch({
      info: () => ({ payload: { version: daemonVersion } }),
      // Pinned for the whole test: the stale registry-paired value, i.e. the
      // real <=60s skew window between the heartbeat and the versions poll.
      versions: {
        payload: {
          current: "1.4.2",
          available: [
            { tag: "1.5.0", publishedAt: "2026-06-01T00:00:00.000Z" },
            { tag: "1.4.2", publishedAt: "2026-05-01T00:00:00.000Z" },
          ],
        },
      },
    });

    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderWithHeartbeat(<VersionMenu />);
    const trigger = await screen.findByRole("button", { name: /Show Spur version information/ });
    fireEvent.click(trigger);
    await waitFor(() => expect(trigger).toHaveTextContent("1.4.2"));
    expect(screen.getByTestId("version-alert-icon")).toBeInTheDocument();

    daemonVersion = "1.5.0";
    // useFooterPopover has no auto-dismiss timer, so advancing fake time
    // cannot close the popover opened above.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
    });

    await waitFor(() => expect(trigger).toHaveTextContent("1.5.0"));
    expect(screen.getByText("Spur").parentElement).toHaveTextContent("1.5.0");
    expect(screen.queryByTestId("version-alert-icon")).not.toBeInTheDocument();
    const currentLabel = screen.getByText("current");
    expect(currentLabel.closest("li")).toHaveTextContent("1.5.0");
  });
});
