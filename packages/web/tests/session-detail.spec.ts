import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { LifecycleAction, SessionLifecycleSnapshot } from "../src/lib/types";
import {
  test,
  expect,
  devices,
  type Locator,
  type Page,
  makeWorkingSession,
  makeCompletedSession,
  makeNeedsInputSession,
  makeSpawningSession,
  makeStoppedSession,
  mockAgentModels,
  mockPrStatusFor,
  mockSpawnDefaults,
  installApiRouteGuardsOnContext,
  selectSessionChat,
} from "./fixtures.js";
import {
  closeSpawnPanel,
  openSpawnModelMenu,
  openSpawnOptions,
} from "./fixtures/spawn-controls.js";

type ElementBox = {
  x: number;
  y: number;
  width: number;
  height: number;
};

function lifecycleReceipt(
  operationId: string,
  sessionId: string,
  action: LifecycleAction,
  phase: "pending" | "failed" | "succeeded",
  revision: number,
): SessionLifecycleSnapshot {
  expect(operationId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  );
  return {
    instanceId: "test-instance",
    revision,
    operation: {
      operationId,
      action,
      phase,
      targetIds: [sessionId],
      outcomes: phase === "pending" ? [] : [{ sessionId, phase }],
    },
  };
}

test.use({ video: process.env.SPUR_SESSION_ARTIFACTS_DIR ? "on" : "off" });

function boxesOverlap(first: ElementBox, second: ElementBox): boolean {
  return (
    first.x < second.x + second.width &&
    first.x + first.width > second.x &&
    first.y < second.y + second.height &&
    first.y + first.height > second.y
  );
}

async function controlContrastSample(target: Locator, kind: "edge" | "ink") {
  const state = await target.evaluate((element, sampleKind) => {
    const style = getComputedStyle(element);
    const probe = document.createElement("span");
    probe.style.color =
      sampleKind === "edge" ? "var(--color-input-border)" : "var(--color-text-primary)";
    element.parentElement!.appendChild(probe);
    const tokenColor = getComputedStyle(probe).color;
    probe.remove();
    const box = element.getBoundingClientRect();
    const svg = element.querySelector("svg");
    return {
      box: { x: box.x, y: box.y, width: box.width, height: box.height },
      color: sampleKind === "edge" ? style.borderTopColor : style.color,
      tokenColor,
      glyphColor: svg ? getComputedStyle(svg).color : null,
      paddingLeft: style.paddingLeft,
      paddingTop: style.paddingTop,
      borderWidth: style.borderTopWidth,
    };
  }, kind);
  expect(state.color).toBe(state.tokenColor);
  const clip = {
    x: Math.max(0, Math.floor(state.box.x) - 2),
    y: Math.max(0, Math.floor(state.box.y) - 2),
    width: 0,
    height: 0,
  };
  clip.width = Math.ceil(state.box.x + state.box.width) - clip.x + 2;
  clip.height = Math.ceil(state.box.y + state.box.height) - clip.y + 2;
  const raster = await target
    .page()
    .screenshot({ clip, scale: "css", animations: "disabled", caret: "hide" });
  const pixels = await target.page().evaluate(
    async ({ png, box, origin, sampleKind, tokenColor }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${png}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Screenshot pixel context unavailable");
      context.drawImage(image, 0, 0);
      const rgba = context.getImageData(0, 0, canvas.width, canvas.height).data;
      const at = (x: number, y: number) => {
        if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height)
          throw new Error("Pixel outside control patch");
        const index = (y * canvas.width + x) * 4;
        return [rgba[index], rgba[index + 1], rgba[index + 2]];
      };
      const channels = tokenColor.match(/^rgb\((\d+), (\d+), (\d+)\)$/);
      if (!channels) throw new Error(`Unsupported computed ink: ${tokenColor}`);
      const expected = channels.slice(1).map(Number);
      let foreground = expected;
      let backgrounds: number[][];
      let matchingInkPixels = 0;
      if (sampleKind === "edge") {
        const x = Math.round(box.x + box.width / 2) - origin.x;
        const y = Math.round(box.y) - origin.y;
        foreground = at(x, y);
        backgrounds = [at(x, y - 1), at(x, y + 1)];
        matchingInkPixels = foreground.every((channel, index) => channel === expected[index])
          ? 1
          : 0;
      } else {
        const counts = new Map<string, { rgb: number[]; count: number }>();
        for (
          let y = Math.ceil(box.y - origin.y) + 2;
          y < Math.floor(box.y + box.height - origin.y) - 2;
          y += 1
        ) {
          for (
            let x = Math.ceil(box.x - origin.x) + 2;
            x < Math.floor(box.x + box.width - origin.x) - 2;
            x += 1
          ) {
            const rgb = at(x, y);
            if (rgb.every((channel, index) => channel === expected[index])) matchingInkPixels += 1;
            else {
              const key = rgb.join(",");
              const previous = counts.get(key);
              counts.set(key, { rgb, count: (previous?.count ?? 0) + 1 });
            }
          }
        }
        const ground = [...counts.values()].sort((a, b) => b.count - a.count)[0];
        if (!ground) throw new Error("No actual control ground in screenshot");
        backgrounds = [ground.rgb];
      }
      const luminance = (rgb: number[]) =>
        rgb
          .map((value) => {
            const channel = value / 255;
            return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
          })
          .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
      const ratios = backgrounds.map((background) => {
        const first = luminance(foreground);
        const second = luminance(background);
        return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
      });
      return { foreground, backgrounds, matchingInkPixels, ratios };
    },
    {
      png: raster.toString("base64"),
      box: state.box,
      origin: clip,
      sampleKind: kind,
      tokenColor: state.tokenColor,
    },
  );
  return { state, pixels, raster };
}

// Reads each character's rendered x-center via Range.getBoundingClientRect() and asserts
// the x-centers are non-decreasing left to right, i.e. the visual order matches the
// original string order. DOM-text assertions (getByText) are unchanged by bidi reordering
// and cannot catch a `dir="rtl"` name that visually reverses — this reads the actual paint
// order instead.
async function assertVisualCharOrder(locator: Locator, expectedText: string): Promise<void> {
  const handle = await locator.elementHandle();
  if (!handle) throw new Error("artifact name element not found");
  const xCenters = await locator.page().evaluate((element) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const textNode = walker.nextNode();
    if (!textNode || !textNode.textContent) return [];
    const range = document.createRange();
    const centers: number[] = [];
    for (let index = 0; index < textNode.textContent.length; index++) {
      range.setStart(textNode, index);
      range.setEnd(textNode, index + 1);
      const rects = range.getClientRects();
      const rect = rects[rects.length - 1];
      centers.push(rect ? rect.x + rect.width / 2 : NaN);
    }
    return centers;
  }, handle);

  expect(xCenters.length).toBe(expectedText.length);
  for (let index = 1; index < xCenters.length; index++) {
    expect(xCenters[index]).toBeGreaterThanOrEqual(xCenters[index - 1] - 0.5);
  }
}

async function expectArtifactControlsOutsideSurface(page: Page): Promise<void> {
  const surfaceBox = await page.getByLabel("Artifact preview surface").boundingBox();
  const previousBox = await page.getByRole("button", { name: "Previous artifact" }).boundingBox();
  const nextBox = await page.getByRole("button", { name: "Next artifact" }).boundingBox();

  expect(surfaceBox).not.toBeNull();
  expect(previousBox).not.toBeNull();
  expect(nextBox).not.toBeNull();
  if (!surfaceBox || !previousBox || !nextBox) {
    throw new Error("Artifact lightbox layout missing bounds");
  }

  expect(boxesOverlap(previousBox, surfaceBox)).toBe(false);
  expect(boxesOverlap(nextBox, surfaceBox)).toBe(false);
}

async function mockTerminalWebSocket(page: Page) {
  await page.addInitScript(() => {
    class MockWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;

      readyState = MockWebSocket.CONNECTING;
      binaryType: BinaryType = "blob";
      bufferedAmount = 0;
      extensions = "";
      protocol = "";
      url: string;
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      onclose: ((event: CloseEvent) => void) | null = null;

      constructor(url: string | URL) {
        this.url = String(url);
        state.sockets.push(this);
        queueMicrotask(() => {
          this.readyState = MockWebSocket.OPEN;
          this.onopen?.(new Event("open"));
        });
      }

      send(_data: string | ArrayBufferLike | Blob | ArrayBufferView) {}

      close(code?: number, reason?: string) {
        if (this.readyState >= MockWebSocket.CLOSING) return;
        this.readyState = MockWebSocket.CLOSED;
        this.onclose?.(
          new CloseEvent("close", {
            code: code ?? 1000,
            reason: reason ?? "Closed",
            wasClean: true,
          }),
        );
      }

      addEventListener() {}

      removeEventListener() {}

      dispatchEvent() {
        return true;
      }
    }

    const state = {
      sockets: [] as MockWebSocket[],
    };

    Object.defineProperty(window, "__directTerminalWsState", {
      configurable: true,
      value: state,
    });
    Object.defineProperty(window, "WebSocket", {
      configurable: true,
      writable: true,
      value: MockWebSocket,
    });
  });
}

async function getTerminalSocketCount(page: Page): Promise<number> {
  return page.evaluate(() => {
    const windowWithState = window as unknown as {
      __directTerminalWsState?: {
        sockets: Array<{ url?: string }>;
      };
    };
    return (
      windowWithState.__directTerminalWsState?.sockets.filter((socket) =>
        socket.url?.includes("/ws?session="),
      ).length ?? 0
    );
  });
}

async function openPhonePane(page: Page, name: "Chat" | "Artifacts"): Promise<Locator> {
  await page
    .getByRole("navigation", { name: "Agent views" })
    .getByRole("button", { name: new RegExp(`^${name}\\b`) })
    .click();
  const dialog = page.getByRole("dialog", { name, exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function openSessionActions(page: Page): Promise<Locator> {
  const trigger = page.getByRole("button", { name: "Agent actions" });
  if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
  return page.getByRole("menu", { name: "Agent actions" });
}

async function clickSessionAction(page: Page, name: string): Promise<void> {
  if (name === "Add agent to desk") {
    const desk = page.getByRole("button", { name: "Desk actions" });
    await desk.click();
    await page.getByRole("menuitem", { name: "Spawn agent", exact: true }).click();
    return;
  }
  const strip = page.getByRole("button", { name, exact: true });
  if (await strip.isVisible()) {
    await strip.click();
    return;
  }
  await (await openSessionActions(page)).getByRole("menuitem", { name, exact: true }).click();
}

async function openTitleMenu(page: Page): Promise<void> {
  await page
    .getByRole("heading", { level: 1 })
    .getByRole("button", { name: /^Rename:/ })
    .click();
}

async function revealDetails(page: Page, name: "Task & Handoff" | "Runtime & Access") {
  await page.getByText(name, { exact: true }).click();
}

async function showArtifacts(page: Page) {
  await page.getByRole("tab", { name: /^Artifacts/ }).click();
  await expect(page.getByRole("tabpanel", { name: /^Artifacts/ })).toBeVisible();
}

async function expectTerminalAvailability(page: Page, available: boolean) {
  await page.getByRole("tab", { name: "Terminal", exact: true }).click();
  const terminal = page.getByRole("tabpanel", { name: "Terminal", exact: true });
  const surface = terminal.getByTestId("direct-terminal-surface");
  if (available) {
    await expect(surface).toHaveAttribute("data-ws-status", "connected");
  } else {
    await expect(terminal).toContainText("Terminal unavailable");
    await expect(surface).toHaveCount(0);
  }
  await selectSessionChat(page);
}

function sessionStatus(page: Page): Locator {
  return page
    .getByRole("banner")
    .filter({ has: page.getByRole("navigation", { name: "Breadcrumb" }) })
    .getByRole("status");
}

function mockSessionDetail(page: Page, session: ReturnType<typeof makeWorkingSession>) {
  return page.route(`**/api/sessions/${session.id}`, (route) => {
    void route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(session),
    });
  });
}

function mockSessionConversation(
  page: Page,
  sessionId: string,
  state: "working" | "waiting" | "needs_input" | "stopped" | "error" | "killed",
) {
  return page.route(`**/api/sessions/${sessionId}/conversation`, (route) => {
    void route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ messages: [], durationMs: 0, state }),
    });
  });
}

function mockSessionConversationPayload(
  page: Page,
  sessionId: string,
  payload: {
    messages: Array<{ role: "user" | "assistant"; text: string; timestampMs: number }>;
    durationMs: number;
    state: "working" | "waiting" | "needs_input" | "stopped" | "error" | "killed";
  },
) {
  return page.route(`**/api/sessions/${sessionId}/conversation`, (route) => {
    void route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(payload),
    });
  });
}

function mockSessionLogs(page: Page, sessionId: string, payload: Array<Record<string, unknown>>) {
  return page.route(`**/api/sessions/${sessionId}/logs`, (route) => {
    void route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(payload),
    });
  });
}

function mockVoiceStatus(page: Page) {
  return page.route("**/api/runtime/voice", (route) => {
    void route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ available: true, modelPath: "/models/ggml-base.en.bin" }),
    });
  });
}

function mockVoiceTranscribe(page: Page, text: string, onRequest?: () => void) {
  return page.route("**/api/runtime/voice/transcribe", async (route) => {
    onRequest?.();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ text }),
    });
  });
}

async function installVoiceMediaMocks(page: Page) {
  await page.addInitScript(() => {
    class TestMediaRecorder {
      mimeType = "audio/webm";
      state = "inactive";
      private listeners = new Map<string, Array<(event?: unknown) => void>>();

      addEventListener(type: string, listener: (event?: unknown) => void) {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
      }

      start() {
        this.state = "recording";
      }

      stop() {
        this.state = "inactive";
        const blob = new Blob(["voice-audio"], { type: this.mimeType });
        this.emit("dataavailable", blob);
        this.emit("stop");
      }

      private emit(type: string, data?: Blob) {
        for (const listener of this.listeners.get(type) ?? []) {
          listener(data ? { data } : undefined);
        }
      }
    }

    Object.defineProperty(window, "MediaRecorder", {
      configurable: true,
      writable: true,
      value: TestMediaRecorder,
    });
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => ({
          getTracks: () => [{ stop() {} }],
        }),
      },
    });
  });
}

async function dispatchTouchSwipe(
  page: Page,
  start: { x: number; y: number },
  end: { x: number; y: number },
) {
  const client = await page.context().newCDPSession(page);
  try {
    await client.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: start.x, y: start.y }],
    });
    await client.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: end.x, y: end.y }],
    });
    await client.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
  } finally {
    await client.detach();
  }
}

async function dispatchPointerPinch(
  surface: ReturnType<Page["locator"]>,
  startGap: number,
  endGap: number,
) {
  const box = await surface.boundingBox();
  if (!box) throw new Error("Artifact pinch surface missing bounds");
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const pointerInit = (id: number, x: number, y: number) => ({
    pointerId: id,
    pointerType: "touch",
    clientX: x,
    clientY: y,
    isPrimary: id === 1,
    bubbles: true,
  });
  await surface.dispatchEvent("pointerdown", pointerInit(1, cx - startGap, cy));
  await surface.dispatchEvent("pointerdown", pointerInit(2, cx + startGap, cy));
  await surface.dispatchEvent("pointermove", pointerInit(1, cx - endGap, cy));
  await surface.dispatchEvent("pointermove", pointerInit(2, cx + endGap, cy));
  await surface.dispatchEvent("pointerup", pointerInit(1, cx - endGap, cy));
  await surface.dispatchEvent("pointerup", pointerInit(2, cx + endGap, cy));
}

// S1: Session detail header
test.describe("S1: Session detail header", () => {
  test("session boot skeleton fits the desktop and phone viewports", async ({ page }, testInfo) => {
    const session = makeWorkingSession({ id: "detail-loading-bar" });
    let releaseSession: (() => void) | undefined;
    const sessionReady = new Promise<void>((resolve) => {
      releaseSession = resolve;
    });
    await page.route(`**/api/sessions/${session.id}`, async (route) => {
      await sessionReady;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(session),
      });
    });

    await page.goto(`/sessions/${session.id}`);
    const loader = page.getByRole("status", { name: "Loading session", exact: true });
    await expect(loader).toBeVisible();
    for (const viewport of [
      { width: 1280, height: 800 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(viewport);
      await expect(page.getByRole("link", { name: "Back to dashboard" })).toBeVisible();
      const bars = loader.locator(".loader-skeleton:visible");
      await expect(bars.first()).toHaveCSS("animation-name", "loader-skeleton-sweep");
      await expect(bars.last()).toBeInViewport();
      expect(await loader.evaluate((node) => node.scrollWidth)).toBeLessThanOrEqual(viewport.width);
    }
    await page.screenshot({ path: testInfo.outputPath("session-loading.png") });
    releaseSession?.();
    await expect(loader).toHaveCount(0);
    await expect(
      page
        .getByRole("navigation", { name: "Breadcrumb" })
        .getByRole("link", { name: "Back to dashboard" }),
    ).toBeVisible();
  });

  test("missing session shows an inline error instead of hanging", async ({ page }) => {
    await page.route("**/api/sessions/detail-missing", (route) => {
      void route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ error: "Session not found" }),
      });
    });
    await page.goto("/sessions/detail-missing");

    await expect(page.getByTestId("session-load-failed")).toContainText(
      "Unable to load this session",
    );
    await expect(page.getByText("Session not found")).toBeVisible();
    await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
    await expect(page.getByRole("status", { name: "Loading session", exact: true })).toHaveCount(0);
    await expect(page.getByRole("link", { name: /back/i })).toBeVisible();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
  });

  test("daemon starting shows the starting card and opens the session once ready", async ({
    page,
  }) => {
    const session = makeWorkingSession({ id: "detail-starting" });
    let ready = false;
    await mockSessionConversation(page, session.id, "working");
    await page.route(`**/api/sessions/${session.id}`, (route) => {
      void route.fulfill(
        ready
          ? { status: 200, contentType: "application/json", body: JSON.stringify(session) }
          : {
              status: 503,
              contentType: "application/json",
              body: JSON.stringify({ error: "Daemon is starting" }),
            },
      );
    });
    await page.goto(`/sessions/${session.id}`);

    const card = page.getByTestId("session-load-starting");
    await expect(card).toBeVisible();
    await expect(card).toContainText("Spur is starting…");
    await expect(card.getByRole("button", { name: "Retry now" })).toBeVisible();
    await expect(page.getByTestId("session-load-failed")).toHaveCount(0);

    ready = true;
    await expect(card).toHaveCount(0, { timeout: 8000 });
    await expect(
      page
        .getByRole("navigation", { name: "Breadcrumb" })
        .getByRole("link", { name: "Back to dashboard" }),
    ).toBeVisible();
  });

  test("project navigation stays visible on desktop and phone", async ({ page }) => {
    const session = makeWorkingSession({ id: "detail-s1-1" });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);
    const breadcrumb = page.getByRole("navigation", { name: "Breadcrumb" });
    const back = breadcrumb.getByRole("link", { name: "Back to dashboard" });
    await expect(back).toBeVisible();
    await expect(back).toHaveAttribute("href", "/");
    const strip = page.locator("[data-session-strip]");
    await expect(strip.getByRole("button", { name: "Terminal" })).toHaveCount(0);
    await expect(strip).not.toContainText(session.prompt);
    expect(
      await strip.evaluate((node) => {
        const rect = node.getBoundingClientRect();
        return rect.left === 0 && rect.right === document.documentElement.clientWidth;
      }),
    ).toBe(true);
    await expect(breadcrumb.getByRole("link", { name: session.project })).toHaveAttribute(
      "href",
      "/",
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(back).toBeVisible();
    await expect(back).toHaveAttribute("href", "/");
  });

  test("checkout group hides completed agents until ellipsis and never shows killed agents", async ({
    page,
  }) => {
    const session = makeWorkingSession({
      id: "detail-s1-desk-active",
      agent: "codex",
      deskGroupMembers: [
        {
          id: "detail-s1-desk-active",
          agent: "codex",
          status: "running",
          state: "working",
          runtimeAlive: true,
        },
        {
          id: "detail-s1-desk-complete",
          agent: "claude",
          status: "completed",
          state: "stopped",
          runtimeAlive: false,
        },
        {
          id: "detail-s1-desk-killed",
          agent: "cursor",
          status: "killed",
          state: "killed",
          runtimeAlive: false,
        },
      ],
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    const nav = page.getByRole("navigation", { name: "Desk" });
    await expect(
      nav
        .locator('[aria-current="page"]')
        .filter({ has: page.getByLabel(/codex.*detail-s1-desk-active/i) }),
    ).toBeVisible();
    await expect(nav.getByRole("link", { name: /claude.*detail-s1-desk-complete/i })).toHaveCount(
      0,
    );
    await expect(nav.getByRole("link", { name: /cursor.*detail-s1-desk-killed/i })).toHaveCount(0);

    await nav.getByRole("button", { name: "Desk actions" }).click();
    await nav.getByRole("menuitem", { name: /show closed/i }).click();

    await expect(nav.getByRole("link", { name: /claude.*detail-s1-desk-complete/i })).toBeVisible();
    await expect(nav.getByRole("link", { name: /cursor.*detail-s1-desk-killed/i })).toHaveCount(0);
  });

  test("breadcrumb shows the project and the active desk tab identifies the agent", async ({
    page,
  }) => {
    const session = makeWorkingSession({
      id: "detail-s1-2",
      project: "my-project",
      agent: "claude",
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    const breadcrumb = page.getByRole("navigation", { name: "Breadcrumb" });
    await expect(breadcrumb.getByRole("link", { name: "my-project" })).toBeVisible();
    const desk = page.getByRole("navigation", { name: "Desk" });
    await expect(
      desk
        .locator('[aria-current="page"]')
        .filter({ has: page.getByLabel(/claude.*detail-s1-2/i) }),
    ).toHaveAttribute("aria-current", "page");
  });

  test("title is shown uppercase bold", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-s1-3",
      slots: { title: "My Session Title", links: [] },
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    const title = page.getByRole("button", { name: "Rename: My Session Title" });
    await expect(title).toBeVisible();
    await expect(title).toHaveCSS("text-transform", "uppercase");
    await expect(title).toHaveCSS("font-weight", "700");
  });

  test("a long phone title reveals its full text and leaves Task actions clickable", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const title =
      "Verify the full session title remains readable when it is long enough to span several lines and reaches the adjacent Task actions control on a narrow phone screen";
    const session = makeWorkingSession({
      id: "detail-phone-title",
      slots: { title, links: [] },
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    const rename = page.getByRole("button", { name: `Rename: ${title}` });
    const tooltip = page.getByRole("tooltip");
    await rename.focus();
    await expect(tooltip).toHaveText(title);
    await rename.press("Escape");
    await expect(tooltip).toBeHidden();

    await rename.hover();
    await expect(tooltip).toHaveText(title);
    const taskActions = page.getByRole("button", { name: "Task actions", exact: true });
    const tipBox = (await tooltip.boundingBox())!;
    expect(tipBox.x + tipBox.width).toBeLessThanOrEqual(390);
    await taskActions.click();
    await expect(page.getByRole("menu", { name: "Task actions" })).toBeVisible();
  });

  test("tab title shows only the task title", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-s1-title",
      slots: { title: "Detail task title", links: [] },
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    await expect(page).toHaveTitle("Detail task title");
  });

  test("manual title edit and clear update the session title", async ({ page }) => {
    let currentSession = makeWorkingSession({
      id: "detail-s1-manual-title",
      slots: { title: "Agent title", titleSource: "agent", links: [] },
    });
    const titleRequests: unknown[] = [];

    await page.route(`**/api/sessions/${currentSession.id}`, (route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(currentSession),
      });
    });
    await page.route(`**/api/sessions/${currentSession.id}/title`, async (route) => {
      const payload = route.request().postDataJSON() as { title: string | null };
      titleRequests.push(payload);
      currentSession = {
        ...currentSession,
        slots:
          payload.title === null
            ? { titleSource: "manual", links: [] }
            : { title: payload.title, titleSource: "manual", links: [] },
      };
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(currentSession),
      });
    });

    await page.goto(`/sessions/${currentSession.id}`);
    await openTitleMenu(page);
    await expect(page.getByRole("dialog", { name: /edit title/i })).toBeVisible();
    await page.getByLabel("Session title").fill("Manual title");
    await page.getByRole("button", { name: /^save$/i }).click();

    await expect(page.getByRole("dialog", { name: /edit title/i })).toBeHidden();
    await expect(page.locator("h1")).toContainText("Manual title");
    expect(titleRequests).toContainEqual({ title: "Manual title" });

    await openTitleMenu(page);
    const titleInput = page.getByLabel("Session title");
    await expect(titleInput).toHaveValue("Manual title");
    const clearInputButton = page.getByRole("button", { name: /clear title input/i });
    await expect(clearInputButton).toBeVisible();
    await clearInputButton.click();
    await expect(titleInput).toHaveValue("");
    await expect(clearInputButton).toBeHidden();
    await page.getByRole("button", { name: /^save$/i }).click();

    await expect(page.getByRole("dialog", { name: /edit title/i })).toBeHidden();
    await expect(page.locator("h1")).toContainText("Implement the feature");
    expect(titleRequests).toContainEqual({ title: null });
  });

  test("the in-input clear control empties the field without saving", async ({ page }) => {
    const currentSession = makeWorkingSession({
      id: "detail-s1-input-clear-only",
      slots: { title: "Agent title", titleSource: "agent", links: [] },
    });
    let titleRequestCount = 0;

    mockSessionDetail(page, currentSession);
    await page.route(`**/api/sessions/${currentSession.id}/title`, async (route) => {
      titleRequestCount += 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(currentSession),
      });
    });

    await page.goto(`/sessions/${currentSession.id}`);
    await openTitleMenu(page);
    const titleInput = page.getByLabel("Session title");
    await expect(titleInput).toHaveValue("Agent title");

    await page.getByRole("button", { name: /clear title input/i }).click();

    await expect(titleInput).toHaveValue("");
    await expect(titleInput).toBeFocused();
    await expect(page.getByRole("dialog", { name: /edit title/i })).toBeVisible();
    expect(titleRequestCount).toBe(0);
  });

  test("clearing via an emptied Save survives a stale session poll landing after it", async ({
    page,
  }) => {
    // Regression for a real bug: SessionDetail polls GET /api/sessions/:id on
    // a fixed interval, independent of any in-flight title mutation. Clearing
    // the title used to call the bare `setSession` setter, which carries no
    // defense against a GET that was already in flight before the clear
    // started and resolves with pre-clear data after the clear's response
    // lands — the poll's stale title silently overwrites the just-cleared
    // title. `Save` and every other session mutator route through
    // `applySessionUpdate`, which bumps `loadRequestIdRef` so `loadSession`
    // discards a response that arrives for a superseded request; clearing
    // must go through the same guard.
    const initialSession = makeWorkingSession({
      id: "detail-s1-clear-race",
      slots: { title: "Agent title", titleSource: "agent", links: [] },
    });

    let getCallCount = 0;
    let releaseStalePoll: () => void = () => {};
    const stalePollGate = new Promise<void>((resolve) => {
      releaseStalePoll = resolve;
    });

    await page.route(`**/api/sessions/${initialSession.id}`, async (route) => {
      getCallCount += 1;
      if (getCallCount === 2) {
        // This is the interval poll fired below via the fake clock: hold its
        // response until the test explicitly releases it, simulating a slow
        // response that was already in flight before Clear resolved.
        await stalePollGate;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(initialSession),
      });
    });
    await page.route(`**/api/sessions/${initialSession.id}/title`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...initialSession,
          slots: { titleSource: "manual", links: [] },
        }),
      });
    });

    await page.clock.install();
    await page.goto(`/sessions/${initialSession.id}`);
    await expect(page.locator("h1")).toContainText("Agent title");

    // Fires SessionDetail's 4s poll interval; that GET is now in flight and
    // held open by stalePollGate above.
    await page.clock.fastForward(4_000);
    await expect.poll(() => getCallCount).toBe(2);

    await openTitleMenu(page);
    await page.getByRole("button", { name: /clear title input/i }).click();
    await page.getByRole("button", { name: /^save$/i }).click();
    await expect(page.getByRole("dialog", { name: /edit title/i })).toBeHidden();
    await expect(page.locator("h1")).toContainText("Implement the feature");

    // Release the stale poll now that the clear has already landed. A
    // correct implementation discards this response as superseded; the buggy
    // one clobbers the cleared title back to "Agent title".
    releaseStalePoll();
    await page.waitForTimeout(200);
    await expect(page.locator("h1")).toContainText("Implement the feature");
  });

  test("title editor popup closes on cancel, escape, and outside click", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-s1-title-popup-dismiss",
      slots: { title: "Agent title", titleSource: "agent", links: [] },
    });
    await mockSessionDetail(page, session);

    await page.goto(`/sessions/${session.id}`);
    const dialog = page.getByRole("dialog", { name: /edit title/i });
    const origin = page.getByRole("button", { name: "Rename: Agent title", exact: true });

    await openTitleMenu(page);
    await expect(dialog).toBeVisible();
    await expect(page.getByLabel("Session title")).toBeFocused();
    await page.getByRole("button", { name: /^cancel$/i }).click();
    await expect(dialog).toBeHidden();
    await expect(origin).toBeFocused();

    await openTitleMenu(page);
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(origin).toBeFocused();

    await openTitleMenu(page);
    await expect(dialog).toBeVisible();
    await page.mouse.click(2, 2);
    await expect(dialog).toBeHidden();
    await expect(origin).toBeFocused();
  });

  test("title save failing with 409 shows a toast and keeps the draft", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-s1-manual-title-409",
      slots: { title: "Agent title", titleSource: "agent", links: [] },
    });
    await mockSessionDetail(page, session);
    await page.route(`**/api/sessions/${session.id}/title`, async (route) => {
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: "title editing unavailable" }),
      });
    });

    await page.goto(`/sessions/${session.id}`);
    await openTitleMenu(page);
    await page.getByLabel("Session title").fill("Manual title");
    await page.getByRole("button", { name: /^save$/i }).click();

    await expect(page.getByText("title editing unavailable")).toBeVisible();
    await expect(page.getByLabel("Session title")).toHaveValue("Manual title");
    await expect(page.locator("h1")).toContainText("Agent title");
    await page.getByRole("button", { name: /^cancel$/i }).click();
    await expect(page.getByRole("dialog", { name: /edit title/i })).toBeHidden();
    await expect(
      page.getByRole("button", { name: "Rename: Agent title", exact: true }),
    ).toBeFocused();
  });

  test("edit title always prefills with the currently displayed title", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-s1-derived-title",
      prompt: "Implement the derived-title feature end to end",
    });
    await mockSessionDetail(page, session);

    await page.goto(`/sessions/${session.id}`);
    await expect(page.locator("h1")).toContainText("Implement the derived-title feature");

    // No stored slot title: the dialog still prefills from the derived
    // string shown in the <h1>, never an empty input.
    await openTitleMenu(page);
    await expect(page.getByLabel("Session title")).toHaveValue(
      "Implement the derived-title feature end to end",
    );
  });

  test("restarts from overflow and offers Restore after pre-launch failure", async ({ page }) => {
    let current = makeWorkingSession({ id: "detail-restart" });
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let calls = 0;
    await page.route(`**/api/sessions/${current.id}`, (route) => route.fulfill({ json: current }));
    await page.route(`**/api/sessions/${current.id}/restore`, async (route) => {
      calls += 1;
      const body = route.request().postDataJSON() as { restart: boolean; operationId: string };
      expect(body).toEqual({ restart: true, operationId: expect.any(String) });
      await held;
      current = {
        ...current,
        status: "stopped",
        state: "stopped",
        runtimeAlive: false,
        lifecycle: lifecycleReceipt(body.operationId, current.id, "restore", "failed", 2),
      };
      await route.fulfill({
        status: 500,
        json: { error: "Restart failed", lifecycle: current.lifecycle },
      });
    });
    await page.goto(`/sessions/${current.id}`);
    await page.getByRole("button", { name: "Agent actions" }).click();
    await page.getByRole("menuitem", { name: "Restart session" }).click();
    await expect.poll(() => calls).toBe(1);
    await expect(page.getByRole("menuitem", { name: "Restarting session" })).toHaveAttribute(
      "aria-busy",
      "true",
    );
    await expect(page.getByRole("button", { name: "Agent actions" })).toBeDisabled();
    finish();
    await expect(page.getByText("Restart failed")).toBeVisible();
    await expect(page.getByRole("button", { name: "Restore", exact: true })).toBeEnabled();
    await page.getByRole("button", { name: "Agent actions" }).click();
    await expect(page.getByRole("menuitem", { name: "Restart session" })).toHaveCount(0);
    expect(calls).toBe(1);
  });

  test("disables Restart from overflow while cold input is pending", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-restart-with-cold-input",
      queuedMessages: { messages: ["held"], awaitingPrompt: true, coldInputPending: true },
    });
    await mockSessionDetail(page, session);
    let calls = 0;
    await page.route(`**/api/sessions/${session.id}/restore`, (route) => {
      calls += 1;
      return route.fulfill({ json: session });
    });
    await page.goto(`/sessions/${session.id}`);
    await page.getByRole("button", { name: "Agent actions", exact: true }).click();
    const restart = page.getByRole("menuitem", { name: "Restart session" });
    await expect(restart).toBeDisabled();
    await restart.click({ force: true });
    await expect(restart).toBeVisible();
    expect(calls).toBe(0);
  });

  test("session actions opens Rename on a touch device with no prior hover", async ({
    browser,
  }) => {
    const context = await browser.newContext({ ...devices["iPhone 13"] });
    const page = await context.newPage();
    const session = makeWorkingSession({
      id: "detail-s1-touch-title",
      slots: { title: "Agent title", titleSource: "agent", links: [] },
    });

    try {
      await mockSessionDetail(page, session);
      await page.goto(`/sessions/${session.id}`);
      await expect(page.locator("h1")).toContainText("Agent title");

      await page.getByRole("button", { name: "Rename: Agent title" }).tap();
      await expect(page.getByRole("dialog", { name: /edit title/i })).toBeVisible();
    } finally {
      await context.close();
    }
  });

  test("title rename is reachable and operable by keyboard", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-s1-keyboard-title",
      slots: { title: "Agent title", titleSource: "agent", links: [] },
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    await page.getByRole("button", { name: "Rename: Agent title" }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog", { name: /edit title/i })).toBeVisible();
  });

  test("current activity visible in the header strip", async ({ page }) => {
    const session = makeWorkingSession({ id: "detail-s1-4" });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    const header = page.getByRole("banner");
    await expect(header.getByText("working", { exact: true })).toBeVisible();
  });

  test("wake timer is visible without opening a dashboard popup", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-s1-wake-timer",
      intervalWake: {
        nextDueAt: new Date(Date.now() + 300_000).toISOString(),
        intervalMs: 300_000,
        message: "Check CI",
        stopCondition: "CI is green",
      },
    });
    await mockSessionDetail(page, session);
    await mockSessionConversation(page, session.id, "working");
    await page.goto(`/sessions/${session.id}`);

    const wake = page.getByRole("banner").getByRole("button", { name: "Interval wake scheduled" });
    await expect(wake).toBeVisible();
    await expect(wake).toContainText(/in \d+m/);
    await revealDetails(page, "Runtime & Access");
    await expect(page.getByText("Wake interval")).toBeVisible();
    await expect(page.getByText("5m").first()).toBeVisible();
    await expect(page.getByText("Wake stop condition")).toBeVisible();
    await expect(page.getByText("CI is green")).toBeVisible();
  });

  test("daily wake timer shows fixed times in detail", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-s1-daily-wake",
      dailyWake: {
        dailyAt: ["09:00", "17:00"],
        nextDueAt: new Date(Date.now() + 300_000).toISOString(),
        message: "Check daily state",
        stopCondition: "Daily checks done",
      },
    });
    await mockSessionDetail(page, session);
    await mockSessionConversation(page, session.id, "working");
    await page.goto(`/sessions/${session.id}`);

    const wake = page.getByRole("banner").getByRole("button", { name: "Daily wake scheduled" });
    await expect(wake).toBeVisible();
    await expect(wake).toContainText(/in \d+m/);
    await revealDetails(page, "Runtime & Access");
    await expect(page.getByText("Wake daily at")).toBeVisible();
    await expect(page.getByText("09:00, 17:00").first()).toBeVisible();
    await expect(page.getByText("Wake stop condition")).toBeVisible();
    await expect(page.getByText("Daily checks done")).toBeVisible();
  });

  test("wake controls open, save, and wake now", async ({ page }) => {
    const artifactsDir = process.env.SPUR_SESSION_ARTIFACTS_DIR ?? "playwright-artifacts";
    mkdirSync(join(artifactsDir, "wake-ui"), { recursive: true });
    await page.setViewportSize({ width: 1440, height: 1000 });

    const wakeRequests: Array<{ method: string; body: unknown }> = [];
    let session = makeWorkingSession({
      id: "detail-s1-wake-controls",
      intervalWake: {
        nextDueAt: new Date(Date.now() + 300_000).toISOString(),
        intervalMs: 300_000,
        message: "Check CI",
        stopCondition: "CI is green",
      },
      scheduledWake: {
        dueAt: new Date(Date.now() + 600_000).toISOString(),
        message: "One-shot check",
      },
      dailyWake: {
        dailyAt: ["09:00"],
        nextDueAt: new Date(Date.now() + 900_000).toISOString(),
        message: "Daily check",
        stopCondition: "Daily done",
      },
    });

    await page.route(`**/api/sessions/${session.id}`, (route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(session),
      });
    });
    await mockSessionConversation(page, session.id, "working");

    await page.route(`**/api/sessions/${session.id}/wake`, async (route) => {
      const body = route.request().postDataJSON() as {
        target: string;
        message?: string;
        dispatch?: boolean;
      };
      wakeRequests.push({ method: route.request().method(), body });
      if (body.dispatch) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(session),
        });
        return;
      }
      session = {
        ...session,
        intervalWake: session.intervalWake
          ? { ...session.intervalWake, message: body.message }
          : undefined,
      };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(session),
      });
    });

    await page.goto(`/sessions/${session.id}`);
    const wakeTrigger = page.getByRole("button", {
      name: "3 wakes configured",
      exact: true,
    });
    const wakeDialog = page.getByRole("dialog", { name: "Wake controls", exact: true });
    const intervalRow = wakeDialog.locator("section").filter({
      has: page.getByRole("textbox", { name: "Interval wake message", exact: true }),
    });
    const intervalMessage = intervalRow.getByRole("textbox");

    await expect(wakeTrigger).toBeVisible();
    await page.screenshot({ path: join(artifactsDir, "wake-ui", "closed.png") });

    await wakeTrigger.click();
    await expect(wakeDialog).toBeVisible();
    await expect(intervalMessage).toHaveValue("Check CI");
    await expect(
      wakeDialog.getByRole("textbox", { name: "Daily wake message", exact: true }),
    ).toHaveValue("Daily check");
    await expect(
      wakeDialog.getByRole("textbox", { name: "Wake message", exact: true }),
    ).toHaveValue("One-shot check");
    await page.screenshot({ path: join(artifactsDir, "wake-ui", "open-all-shapes.png") });

    await intervalMessage.fill("Updated CI");
    await intervalRow.getByRole("button", { name: "Save message", exact: true }).click();
    await expect(page.getByText("Wake message saved", { exact: true })).toBeVisible();
    const saveRequest = { method: "POST", body: { target: "interval", message: "Updated CI" } };
    expect(wakeRequests).toEqual([saveRequest]);
    await page.screenshot({ path: join(artifactsDir, "wake-ui", "saving.png") });

    await page.reload();
    await wakeTrigger.click();
    await expect(intervalMessage).toHaveValue("Updated CI");
    await intervalRow.getByRole("button", { name: "Wake now", exact: true }).click();
    await expect(page.getByText("Wake message sent", { exact: true })).toBeVisible();
    expect(wakeRequests).toEqual([
      saveRequest,
      { method: "POST", body: { target: "interval", dispatch: true } },
    ]);
    await expect(wakeDialog.getByRole("alert")).toHaveCount(0);

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByRole("navigation", { name: "Agent", exact: true })).toBeVisible();
    await expect(wakeTrigger).toHaveAttribute("aria-expanded", "true");
    await expect(intervalMessage).toHaveValue("Updated CI");
    await page.keyboard.press("Escape");
    await expect(wakeDialog).toHaveCount(0);
    await wakeTrigger.click();
    await expect(wakeDialog).toBeVisible();
    await expect(intervalMessage).toHaveValue("Updated CI");
    await page.screenshot({ path: join(artifactsDir, "wake-ui", "mobile.png") });
  });

  test("opening detail marks an unseen needs_input session opened", async ({ page }) => {
    let session = makeNeedsInputSession({
      id: "detail-s1-opened-needs-input",
      hasUnseenAttention: true,
    });
    let openedRequests = 0;
    await page.route(`**/api/sessions/${session.id}`, (route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(session),
      });
    });
    await page.route(`**/api/sessions/${session.id}/opened`, (route) => {
      openedRequests += 1;
      session = {
        ...session,
        hasUnseenAttention: false,
        lastOpenedAt: "2026-04-28T10:01:00.000Z",
      };
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(session),
      });
    });

    await page.goto(`/sessions/${session.id}`);

    await expect.poll(() => openedRequests).toBe(1);
  });

  test("copy task button writes the task prompt to clipboard", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const prompt = "Short visible prompt\n\nFull prompt details";
    const session = makeWorkingSession({ id: "detail-s1-copy-prompt", prompt });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    await revealDetails(page, "Task & Handoff");
    await page.getByRole("button", { name: "Copy task" }).click();

    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(prompt);
    await expect(page.getByText("Task copied")).toBeVisible();
  });
});

test.describe("Spur ToDo audit", () => {
  test("empty projection hides the ToDo section without an error", async ({ page }) => {
    const session = makeStoppedSession({ id: "detail-todo-empty" });
    await mockSessionDetail(page, session);
    const todo = page.waitForResponse(`**/api/sessions/${session.id}/todo`);
    await page.goto(`/sessions/${session.id}`);

    expect((await todo).ok()).toBe(true);
    await expect(page.getByRole("region", { name: "ToDo", exact: true })).toHaveCount(0);
    await expect(page.getByText(/ToDo unavailable/)).toHaveCount(0);
  });

  test("renders delayed loading then a resolved expandable projection", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const session = makeCompletedSession({ id: "detail-todo-resolved" });
    await mockSessionDetail(page, session);
    let releaseTodo: (() => void) | undefined;
    const todoReady = new Promise<void>((resolve) => {
      releaseTodo = resolve;
    });
    await page.route(`**/api/sessions/${session.id}/todo`, async (route) => {
      await todoReady;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          revision: "event-2",
          status: "resolved",
          counts: { total: 1, open: 0, held: 0, completed: 1, cancelled: 0 },
          items: [
            {
              id: "item-12345678",
              text: "Implement native ToDo",
              status: "completed",
              added: {
                reason: "Session objective requires it",
                actor: { kind: "agent", agent: "codex", sessionId: session.id },
                at: "2026-08-20T10:00:00.000Z",
              },
              latestTransition: {
                type: "completed",
                reason: "All checks passed",
                actor: { kind: "agent", agent: "codex", sessionId: session.id },
                at: "2026-08-20T10:10:00.000Z",
              },
              history: [
                {
                  eventId: "event-1",
                  type: "item_added",
                  reason: "Session objective requires it",
                  actor: { kind: "agent", agent: "codex", sessionId: session.id },
                  at: "2026-08-20T10:00:00.000Z",
                },
                {
                  eventId: "event-2",
                  type: "item_completed",
                  reason: "All checks passed",
                  actor: { kind: "agent", agent: "codex", sessionId: session.id },
                  at: "2026-08-20T10:10:00.000Z",
                },
              ],
            },
          ],
          finishOverrides: [],
        }),
      });
    });

    await page.goto(`/sessions/${session.id}`);
    await page.getByRole("region", { name: "Task" }).getByRole("button").click();
    const task = page.getByRole("dialog", { name: "Task" });
    await expect(page.getByLabel("Loading ToDo")).toBeVisible();
    const screenshotDir = join(
      process.env["SPUR_SESSION_ARTIFACTS_DIR"] ?? test.info().outputDir,
      "screenshots",
    );
    mkdirSync(screenshotDir, { recursive: true });
    await page.screenshot({ path: join(screenshotDir, "todo-loading.png"), fullPage: true });
    releaseTodo?.();
    await expect(page.getByLabel("1 of 1 ToDo items resolved")).toBeVisible();
    await expect(page.getByText("0 open")).toHaveCount(0);
    await expect(page.getByText("0 held")).toHaveCount(0);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await task.getByRole("button", { name: /1 done/ }).click();
    const toggle = task.getByRole("button", { name: /Implement native ToDo/ });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(
      page.locator("#todo-audit-item-12345678").getByText("All checks passed"),
    ).toBeVisible();
    await page.screenshot({ path: join(screenshotDir, "todo-resolved.png"), fullPage: true });
  });

  test("phone ToDo item text wraps before and after expansion without horizontal overflow", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const session = makeCompletedSession({ id: "detail-todo-overflow" });
    await mockSessionDetail(page, session);
    const longToken = "supercalifragilisticexpialidocious".repeat(12);
    await page.route(`**/api/sessions/${session.id}/todo`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          revision: "event-1",
          status: "active",
          counts: { total: 1, open: 1, held: 0, completed: 0, cancelled: 0 },
          items: [
            {
              id: "item-overflow1",
              text: longToken,
              status: "open",
              added: {
                reason: "Session objective requires it",
                actor: { kind: "agent", agent: "codex", sessionId: session.id },
                at: "2026-08-20T10:00:00.000Z",
              },
              history: [
                {
                  eventId: "event-1",
                  type: "item_added",
                  reason: "Session objective requires it",
                  actor: { kind: "agent", agent: "codex", sessionId: session.id },
                  at: "2026-08-20T10:00:00.000Z",
                },
              ],
            },
          ],
          finishOverrides: [],
        }),
      });
    });

    await page.goto(`/sessions/${session.id}`);
    await page.getByRole("button", { name: /^ToDo/ }).click();
    const active = page.getByRole("list", { name: "Spur ToDo items", exact: true });
    const toggle = active.getByRole("button", { name: new RegExp(longToken.slice(0, 30)) });
    await expect(toggle).toBeVisible();
    const textSpan = toggle.getByText(longToken, { exact: true });
    await expect(textSpan).toHaveCount(1);

    const collapsed = await textSpan.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
      height: element.getBoundingClientRect().height,
    }));
    expect(collapsed.scrollWidth).toBeLessThanOrEqual(collapsed.clientWidth + 1);
    expect(collapsed.height).toBeGreaterThan(44);
    await expect(toggle).toHaveAttribute("aria-expanded", "false");

    const collapsedButtonOverflow = await toggle.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));
    expect(collapsedButtonOverflow.scrollWidth).toBe(collapsedButtonOverflow.clientWidth);

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");

    const expanded = await textSpan.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
      height: element.getBoundingClientRect().height,
    }));
    expect(expanded.scrollWidth).toBeLessThanOrEqual(expanded.clientWidth + 1);
    expect(expanded.height).toBeGreaterThanOrEqual(collapsed.height);
    await expect(
      active.getByText("Session objective requires it", { exact: true }).last(),
    ).toBeVisible();

    const expandedButtonOverflow = await toggle.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));
    expect(expandedButtonOverflow.scrollWidth).toBe(expandedButtonOverflow.clientWidth);
  });
});

// S2: Actions bar
test.describe("S2: Actions bar", () => {
  for (const width of [1440, 390]) {
    test(`compact layout keeps details folded and actions reachable at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      const session = makeWorkingSession({
        id: `detail-compact-${width}`,
        prompt: "Compact layout\n\nTask details stay available on demand.",
        error: "A visible session error",
      });
      await mockSessionDetail(page, session);
      await mockSessionConversationPayload(page, session.id, {
        messages: [{ role: "assistant", text: "Conversation stays first.", timestampMs: 1 }],
        durationMs: 1_000,
        state: "waiting",
      });
      await mockTerminalWebSocket(page);
      await page.goto(`/sessions/${session.id}`);
      await expect(
        page.getByRole("alert").filter({ hasText: "A visible session error" }),
      ).toBeVisible();
      if (width === 1440) {
        await selectSessionChat(page);
        for (const name of ["Task & Handoff", "Runtime & Access"] as const) {
          await expect(page.getByText(name, { exact: true }).locator("..")).toHaveJSProperty(
            "open",
            false,
          );
        }
      } else {
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await openPhonePane(page, "Chat");
      }
      await expect(page.getByText("Conversation stays first.")).toBeVisible();
      if (width === 390) {
        await page.getByRole("button", { name: "Back", exact: true }).click();
        await expect(page.getByRole("button", { name: "Chat", exact: true })).toBeFocused();
      }
      await expect(page.getByRole("button", { name: "Copy task" })).toBeHidden();
      const menuName = "Agent actions";
      const more = page.getByRole("button", { name: menuName });
      await more.focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("menu", { name: menuName })).toBeVisible();
      await expect(page.getByRole("menuitem", { name: "Logs", exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu", { name: menuName })).toHaveCount(0);
      await expect(more).toBeFocused();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);

      if (width === 1440) {
        await revealDetails(page, "Task & Handoff");
        await expect(page.getByRole("button", { name: "Copy task" })).toBeVisible();
        await revealDetails(page, "Runtime & Access");
        await expect(page.getByText("Worktree path")).toBeVisible();
        await page.getByRole("tab", { name: "Terminal", exact: true }).click();
        await expect(page.getByRole("tab", { name: "Terminal", exact: true })).toHaveAttribute(
          "aria-selected",
          "true",
        );
        await expect(page).not.toHaveURL(/terminal=/);
        await page.getByRole("button", { name: "Open pane fullscreen" }).click();
      } else {
        await page.getByRole("region", { name: "Task" }).getByRole("button").click();
        const task = page.getByRole("dialog", { name: "Task" });
        await expect(task.getByRole("button", { name: "Copy task" })).toBeVisible();
        await task.getByRole("button", { name: "Back" }).click();
        await page.getByRole("button", { name: "Runtime", exact: true }).click();
        const runtime = page.getByRole("dialog", { name: "Runtime" });
        await expect(runtime.getByText(session.worktreePath, { exact: true })).toBeVisible();
        await runtime.getByRole("button", { name: "Close runtime" }).click();
        await page.getByRole("button", { name: "Terminal", exact: true }).click();
      }
      await expect(page).toHaveURL(new RegExp(`terminal=${session.id}`));
      await page
        .getByRole("button", { name: width === 390 ? "Back" : "Close terminal", exact: true })
        .click();
      await expect(page).not.toHaveURL(/terminal=/);
    });
  }

  test("desktop entry opens an attachable Terminal inline by default", async ({ page }) => {
    const session = makeWorkingSession({ id: "detail-s2-1" });
    await mockSessionDetail(page, session);
    await mockTerminalWebSocket(page);
    await page.goto(`/sessions/${session.id}`);

    await expect(page.getByRole("tab", { name: "Terminal", exact: true })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    const terminal = page.getByRole("tabpanel", { name: "Terminal", exact: true });
    await expect(terminal).toBeVisible();
    await expect(page).not.toHaveURL(/terminal=/);
    await expect(terminal.getByTestId("direct-terminal-surface")).toHaveAttribute(
      "data-ws-status",
      "connected",
    );
    await expect(terminal.getByTestId("direct-terminal-header")).toHaveCount(0);
  });

  test("Pause action visible when session is running", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-s2-2",
      status: "running",
      runtimeAlive: true,
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
  });

  test("completed task retains artifacts and messaging until Close Session", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-task-completed",
      state: "completed",
      artifacts: [
        {
          id: "proof.zip",
          name: "proof.zip",
          size: 12,
          mimeType: "application/zip",
          kind: "download",
          origin: "intentional",
          createdAt: "2026-01-02T10:00:00.000Z",
          updatedAt: "2026-01-02T10:00:00.000Z",
        },
      ],
    });
    await mockSessionDetail(page, session);
    await mockSessionConversation(page, session.id, "waiting");
    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);
    await expect(page.locator("header").getByText("completed", { exact: true })).toBeVisible();
    await expect(page.getByPlaceholder("Message...")).toBeEnabled();
    await expect(page.getByRole("button", { name: "Close Session" })).toHaveAttribute(
      "title",
      "Stop the agent and services, delete artifacts, remove the worktree",
    );
    await showArtifacts(page);
    await expect(page.getByText("proof.zip", { exact: true })).toBeVisible();
    session.status = "completed";
    session.state = "stopped";
    session.runtimeAlive = false;
    await page.reload();
    await expect(page.locator("header").getByText("closed", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: /^reopen$/i })).toBeVisible();
  });

  test("Close Session action visible when session is closable", async ({ page }) => {
    const session = makeWorkingSession({ id: "detail-s2-3" });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    const actions = await openSessionActions(page);
    await expect(actions.getByRole("menuitem", { name: "Close Session" })).toBeVisible();
  });

  test("Kill action visible for a live session", async ({ page }) => {
    const session = makeWorkingSession({ id: "detail-s2-4" });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    const actions = await openSessionActions(page);
    await expect(actions.getByRole("menuitem", { name: "Kill", exact: true })).toBeVisible();
  });

  test("Kill action shows confirm dialog", async ({ page }) => {
    const session = makeWorkingSession({ id: "detail-s2-5" });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    let dialogShown = false;
    page.once("dialog", (dialog) => {
      dialogShown = true;
      void dialog.dismiss();
    });

    await clickSessionAction(page, "Kill");
    expect(dialogShown).toBe(true);
  });

  for (const action of ["restore", "reopen"] as const) {
    test(`pending ${action} shows starting until a settled receipt`, async ({ page }) => {
      const session = (action === "restore" ? makeStoppedSession : makeCompletedSession)({
        id: `detail-pending-${action}`,
        runtimeAlive: false,
      });
      await mockSessionDetail(page, session);
      await mockSessionConversation(page, session.id, "waiting");
      await mockTerminalWebSocket(page);
      let settle!: () => void;
      const pending = new Promise<void>((resolve) => {
        settle = resolve;
      });
      await page.route(`**/api/sessions/${session.id}/${action}`, async (route) => {
        const body = route.request().postDataJSON() as { operationId: string };
        session.lifecycle = lifecycleReceipt(body.operationId, session.id, action, "pending", 1);
        await pending;
        Object.assign(session, {
          status: action === "restore" ? "running" : "errored",
          state: action === "restore" ? "waiting" : "error",
          runtimeAlive: action === "restore",
          tmuxSession: action === "restore" ? `spur-${session.id}` : null,
          lifecycle: lifecycleReceipt(
            body.operationId,
            session.id,
            action,
            action === "restore" ? "succeeded" : "failed",
            2,
          ),
        });
        await route.fulfill({ json: session });
      });
      await page.goto(`/sessions/${session.id}`);
      const status = sessionStatus(page);
      await page.getByRole("button", { name: new RegExp(`^${action}$`, "i") }).click();
      await expect(status).toContainText("starting");
      await expect(status).not.toContainText("working");
      await expectTerminalAvailability(page, false);
      await expect(page.getByRole("button", { name: "Agent actions" })).toBeDisabled();
      await expect(page.getByRole("button", { name: /^send now/i })).toHaveCount(0);
      await expect(page.getByPlaceholder(/^Message\.\.\./)).toHaveCount(0);
      await page.reload();
      await expect(status).toContainText("starting");
      const actions = await openSessionActions(page);
      await expect(
        actions.getByRole("menuitem", { name: "Handoff to another agent" }),
      ).toBeDisabled();
      await expect(actions.getByRole("menuitem", { name: "Logs" })).toBeEnabled();
      await page.keyboard.press("Escape");
      settle();
      await expect(status).toContainText(action === "restore" ? "waiting" : "error");
      await expect(status).not.toContainText("starting");
      if (action === "restore") {
        await expectTerminalAvailability(page, true);
        await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeEnabled();
        await page.getByPlaceholder(/^Message\.\.\./).fill("Ready");
        await expect(page.getByRole("button", { name: /^send now/i })).toBeEnabled();
      } else {
        await expect(page.getByRole("button", { name: /^restore$/i })).toBeEnabled();
        await expectTerminalAvailability(page, false);
      }
    });
  }

  test("restores an exited agent from detail while the pane remains alive", async ({ page }) => {
    const session = makeStoppedSession({
      id: "detail-exited-live-pane",
      status: "errored",
      state: "error",
      runtimeAlive: true,
      error: "Agent runtime exited unexpectedly.",
    });
    await mockSessionDetail(page, session);
    let calls = 0;
    await page.route(`**/api/sessions/${session.id}/restore`, async (route) => {
      calls += 1;
      const { operationId } = route.request().postDataJSON() as { operationId: string };
      session.status = "running";
      session.state = "waiting";
      session.error = "";
      session.lifecycle = lifecycleReceipt(operationId, session.id, "restore", "succeeded", 2);
      await route.fulfill({ json: session });
    });
    await page.goto(`/sessions/${session.id}`);
    await page.getByRole("button", { name: /^restore$/i }).click();
    await expect.poll(() => calls).toBe(1);
  });

  test("answers the restored pane's question without flushing its cold queue", async ({ page }) => {
    const session = makeStoppedSession({
      id: "detail-cold-restore-question",
      state: "stale",
      queuedMessages: {
        messages: ["Retained prompt"],
        awaitingPrompt: false,
        coldInputPending: true,
      },
    });
    const answers: unknown[] = [];
    await mockSessionDetail(page, session);
    await page.route(`**/api/sessions/${session.id}/restore`, (route) => {
      const { operationId } = route.request().postDataJSON() as { operationId: string };
      session.status = "running";
      session.state = "needs_input";
      session.runtimeAlive = true;
      session.request = {
        kind: "question",
        id: "restored-question",
        askedAt: new Date().toISOString(),
        questions: [
          {
            question: "Which target?",
            options: [{ text: "Fixture", value: "fixture" }],
            images: [],
            imageBytes: [],
          },
        ],
        answers: [],
        current: 0,
      };
      session.lifecycle = lifecycleReceipt(operationId, session.id, "restore", "succeeded", 2);
      return route.fulfill({ json: session });
    });
    await page.route(`**/api/sessions/${session.id}/answer`, (route) => {
      answers.push(route.request().postDataJSON());
      delete session.request;
      return route.fulfill({ json: { ok: true } });
    });
    await page.goto(`/sessions/${session.id}`);
    await page.getByRole("button", { name: "Restore", exact: true }).click();
    await selectSessionChat(page);
    await expect(page.getByText("Which target?")).toBeVisible();
    await expect(page.getByRole("button", { name: "Send queued message #1 now" })).toBeDisabled();
    await page
      .getByRole("region", { name: "Agent questions" })
      .getByRole("button", { name: "Answer" })
      .click();
    await page
      .getByRole("dialog", { name: "Questions from claude" })
      .getByRole("button", { name: "Fixture" })
      .click();
    await expect
      .poll(() => answers)
      .toEqual([{ requestId: "restored-question", questionIndex: 0, value: "fixture" }]);
    await expect(
      page.getByRole("list", { name: "Queued messages list" }).getByText("Retained prompt"),
    ).toBeVisible();
  });

  test("reviews restored interface consent without flushing the cold queue", async ({ page }) => {
    const message = "ordinary live queue during consent";
    const error = "Answer the pending interface consent before queueing a message.";
    const session = makeStoppedSession({
      id: "detail-cold-restore-consent",
      state: "stale",
      queuedMessages: {
        messages: ["Retained prompt"],
        awaitingPrompt: false,
        coldInputPending: true,
      },
    });
    const decisions: unknown[] = [];
    const queued: unknown[] = [];
    await mockSessionDetail(page, session);
    await page.route(`**/api/sessions/${session.id}/restore`, (route) => {
      const { operationId } = route.request().postDataJSON() as { operationId: string };
      session.status = "running";
      session.state = "needs_input";
      session.runtimeAlive = true;
      session.request = {
        kind: "consent",
        id: "restored-consent",
        askedAt: new Date().toISOString(),
        summary: "Allow the fixture flag?",
        surfaces: ["CLI run"],
        manifestArtifact: "interface-manifest.md",
        images: [],
        imageBytes: [],
      };
      session.lifecycle = lifecycleReceipt(operationId, session.id, "restore", "succeeded", 2);
      return route.fulfill({ json: session });
    });
    await page.route(`**/api/sessions/${session.id}/send`, (route) => {
      queued.push(route.request().postDataJSON());
      return route.fulfill({ status: 409, json: { error } });
    });
    await page.route(`**/api/sessions/${session.id}/answer`, (route) => {
      decisions.push(route.request().postDataJSON());
      delete session.request;
      return route.fulfill({ json: { ok: true } });
    });
    await page.goto(`/sessions/${session.id}`);
    await page.getByRole("button", { name: "Restore", exact: true }).click();
    await selectSessionChat(page);
    await expect(page.getByRole("button", { name: "Send queued message #1 now" })).toBeDisabled();
    const composer = page.getByPlaceholder("Message...");
    await composer.fill(message);
    await page.getByRole("button", { name: /^queue$/i }).click();
    await expect(page.getByRole("alert").filter({ hasText: error })).toBeVisible();
    expect(queued).toEqual([{ message, queue: true }]);
    await expect(composer).toHaveValue(message);
    await expect(page.getByText("Retained prompt")).toBeVisible();
    await page
      .getByRole("region", { name: "Interface consent" })
      .getByRole("button", { name: "Review" })
      .click();
    const dialog = page.getByRole("dialog", { name: "Interface consent from claude" });
    await expect(dialog.getByRole("button", { name: "Approve" })).toBeEnabled();
    expect(decisions).toEqual([]);
    await dialog.getByRole("button", { name: "Reject" }).click();
    await expect
      .poll(() => decisions)
      .toEqual([{ challenge: "restored-consent", decision: "rejected" }]);
    await expect(page.getByText("Retained prompt")).toBeVisible();
  });

  test("restore failure shows a persistent dismissible toast", async ({ page }) => {
    const session = makeStoppedSession({ id: "detail-s2-restore-fail" });
    await mockSessionDetail(page, session);
    await page.route(`**/api/sessions/${session.id}/restore`, async (route) => {
      await route.fulfill({
        status: 502,
        contentType: "text/plain",
        body: "Restore detail failed",
      });
    });
    await page.goto(`/sessions/${session.id}`);

    await page.getByRole("button", { name: /^restore$/i }).click();

    await expect(
      page.getByRole("alert").filter({ hasText: "Restore detail failed" }),
    ).toBeVisible();
    await page.waitForTimeout(3000);
    await expect(
      page.getByRole("alert").filter({ hasText: "Restore detail failed" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Dismiss toast" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Restore detail failed" })).toHaveCount(
      0,
    );
  });

  test("long persistent error toast stays bounded and dismissible on mobile", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    const session = makeStoppedSession({ id: "detail-s2-restore-long-toast" });
    const longError = Array.from({ length: 80 }, (_, index) => {
      return `Restore failed line ${index + 1}: Spur daemon reported a detailed persistent error.`;
    }).join("\n");
    await mockSessionDetail(page, session);
    await page.route(`**/api/sessions/${session.id}/restore`, async (route) => {
      await route.fulfill({
        status: 502,
        contentType: "text/plain",
        body: longError,
      });
    });
    await page.goto(`/sessions/${session.id}`);

    await page.getByRole("button", { name: /^restore$/i }).click();

    const toast = page.getByRole("alert").filter({ hasText: "Restore failed line 80" });
    await expect(toast).toBeVisible();

    const metrics = await toast.evaluate((element) => {
      if (!(element instanceof HTMLElement)) {
        throw new Error("Expected toast element");
      }
      const scrollArea = element.querySelector("[data-toast-scroll]");
      if (!(scrollArea instanceof HTMLElement)) {
        throw new Error("Expected toast scroll region");
      }
      const rect = element.getBoundingClientRect();
      const scrollAreaRect = scrollArea.getBoundingClientRect();
      const backgroundColor = window.getComputedStyle(element).backgroundColor;
      const probe = document.createElement("div");
      probe.style.backgroundColor = "var(--color-bg-base)";
      document.body.append(probe);
      const expectedBackgroundColor = window.getComputedStyle(probe).backgroundColor;
      probe.remove();
      return {
        backgroundColor,
        bottom: rect.bottom,
        expectedBackgroundColor,
        scrollAreaClientHeight: scrollArea.clientHeight,
        scrollAreaScrollHeight: scrollArea.scrollHeight,
        scrollAreaTop: scrollAreaRect.top,
        top: rect.top,
      };
    });
    expect(metrics.top).toBeGreaterThanOrEqual(0);
    expect(metrics.bottom).toBeLessThanOrEqual(640);
    expect(metrics.scrollAreaTop).toBeGreaterThanOrEqual(metrics.top);
    expect(metrics.scrollAreaClientHeight).toBeLessThan(metrics.scrollAreaScrollHeight);
    expect(metrics.backgroundColor).toBe(metrics.expectedBackgroundColor);

    const closeButton = toast.getByRole("button", { name: "Dismiss toast" });
    await expect(closeButton).toBeVisible();
    const closeBox = await closeButton.boundingBox();
    expect(closeBox).not.toBeNull();
    if (!closeBox) {
      throw new Error("Expected dismiss button bounds");
    }
    expect(closeBox.y).toBeGreaterThanOrEqual(0);
    expect(closeBox.y + closeBox.height).toBeLessThanOrEqual(640);

    await toast.evaluate((element) => {
      if (!(element instanceof HTMLElement)) {
        throw new Error("Expected toast element");
      }
      const scrollArea = element.querySelector("[data-toast-scroll]");
      if (!(scrollArea instanceof HTMLElement)) {
        throw new Error("Expected toast scroll region");
      }
      scrollArea.scrollTop = scrollArea.scrollHeight;
    });
    await expect(closeButton).toBeVisible();
    await closeButton.click();
    await expect(toast).toHaveCount(0);
  });

  for (const prAction of ["close", "leave_open"] as const) {
    test(`Kill retries with ${prAction} PR action without a second dirty confirmation`, async ({
      page,
    }) => {
      const session = makeWorkingSession({ id: "detail-s2-open-pr" });
      await mockSessionDetail(page, session);

      let killAttempts = 0;
      const killBodies: string[] = [];
      let releaseRetry!: () => void;
      const pendingRetry = new Promise<void>((resolve) => {
        releaseRetry = resolve;
      });
      await page.route(`**/api/sessions/${session.id}/kill`, async (route) => {
        killAttempts += 1;
        killBodies.push(route.request().postData() ?? "");
        if (killAttempts === 1) {
          await route.fulfill({
            status: 409,
            contentType: "application/json",
            body: JSON.stringify({
              code: "open_pr_action_required",
              sessionId: session.id,
              pr: {
                number: 42,
                title: "Close me",
                url: "https://github.com/test/repo/pull/42",
              },
            }),
          });
          return;
        }
        await pendingRetry;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true }),
        });
      });

      let dialogCount = 0;
      page.on("dialog", (dialog) => {
        dialogCount += 1;
        void dialog.accept();
      });

      await page.goto(`/sessions/${session.id}`);
      await clickSessionAction(page, "Kill");

      await expect(page.getByRole("dialog", { name: "Open Pull Request" })).toBeVisible();
      await page
        .getByRole("button", {
          name: prAction === "close" ? "Close Pull Request" : "Leave Pull Request Open",
        })
        .click();

      await expect.poll(() => killAttempts).toBe(2);
      if (prAction === "leave_open")
        await expect(page.getByRole("dialog", { name: "Open Pull Request" })).toHaveCount(0);
      releaseRetry();
      expect(dialogCount).toBe(1);
      expect(killBodies).toEqual([
        JSON.stringify({ force: true }),
        JSON.stringify({ force: true, prAction }),
      ]);
    });
  }

  test("Complete skips the PR check and retries when GitHub is rate limited", async ({ page }) => {
    const session = makeWorkingSession({ id: "detail-s2-pr-check" });
    await mockSessionDetail(page, session);

    let completeAttempts = 0;
    const completeBodies: { operationId: string; skipPrCheck?: boolean }[] = [];
    await page.route(`**/api/sessions/${session.id}/complete`, async (route) => {
      completeAttempts += 1;
      expect(route.request().method()).toBe("POST");
      expect(route.request().headers()["content-type"]).toBe("application/json");
      const body = route.request().postDataJSON() as { operationId: string; skipPrCheck?: boolean };
      expect(body).toEqual(
        completeAttempts === 1
          ? { operationId: body.operationId }
          : { operationId: body.operationId, skipPrCheck: true },
      );
      completeBodies.push(body);
      session.lifecycle = lifecycleReceipt(
        body.operationId,
        session.id,
        "complete",
        "pending",
        completeAttempts * 2 - 1,
      );
      if (completeAttempts === 1) {
        session.lifecycle = lifecycleReceipt(body.operationId, session.id, "complete", "failed", 2);
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({
            code: "github_pr_check_unavailable",
            sessionId: session.id,
            rateLimited: true,
            lifecycle: session.lifecycle,
            pr: {
              number: 42,
              repo: "test/repo",
              url: "https://github.com/test/repo/pull/42",
            },
          }),
        });
        return;
      }
      session.status = "completed";
      session.state = "stopped";
      session.runtimeAlive = false;
      session.lifecycle = lifecycleReceipt(
        body.operationId,
        session.id,
        "complete",
        "succeeded",
        4,
      );
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(session),
      });
    });

    await page.goto(`/sessions/${session.id}`);
    await clickSessionAction(page, "Close Session");

    const dialog = page.getByRole("dialog", { name: "GitHub PR Check Unavailable" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("link")).toHaveAttribute(
      "href",
      "https://github.com/test/repo/pull/42",
    );
    await dialog.getByRole("button", { name: "Skip PR Check & Proceed" }).click();

    await expect.poll(() => completeAttempts).toBe(2);
    expect(completeBodies).toEqual([
      { operationId: completeBodies[0].operationId },
      { operationId: completeBodies[1].operationId, skipPrCheck: true },
    ]);
    expect(completeBodies[1].operationId).not.toBe(completeBodies[0].operationId);
  });

  test("PR check dialog hides Retry when the failure is not a rate limit", async ({ page }) => {
    const session = makeWorkingSession({ id: "detail-s2-pr-check-generic" });
    await mockSessionDetail(page, session);

    await page.route(`**/api/sessions/${session.id}/complete`, async (route) => {
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          code: "github_pr_check_unavailable",
          sessionId: session.id,
          rateLimited: false,
          pr: {
            number: 42,
            repo: "test/repo",
            url: "https://github.com/test/repo/pull/42",
          },
        }),
      });
    });

    await page.goto(`/sessions/${session.id}`);
    await clickSessionAction(page, "Close Session");

    const dialog = page.getByRole("dialog", { name: "GitHub PR Check Unavailable" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Retry PR Check" })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Skip PR Check & Proceed" })).toBeVisible();
  });

  test("PR check dialog renders fallback text and no link when there is no PR", async ({
    page,
  }) => {
    const session = makeWorkingSession({ id: "detail-s2-pr-check-nopr" });
    await mockSessionDetail(page, session);

    await page.route(`**/api/sessions/${session.id}/complete`, async (route) => {
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          code: "github_pr_check_unavailable",
          sessionId: session.id,
          rateLimited: true,
          pr: null,
        }),
      });
    });

    await page.goto(`/sessions/${session.id}`);
    await clickSessionAction(page, "Close Session");

    const dialog = page.getByRole("dialog", { name: "GitHub PR Check Unavailable" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText("No linked pull request URL is available.")).toBeVisible();
    await expect(dialog.getByRole("link")).toHaveCount(0);
  });

  test("PR check dialog Retry resends the original request without skipPrCheck", async ({
    page,
  }) => {
    const session = makeWorkingSession({ id: "detail-s2-pr-check-retry" });
    await mockSessionDetail(page, session);

    let completeAttempts = 0;
    const completeBodies: { operationId: string }[] = [];
    await page.route(`**/api/sessions/${session.id}/complete`, async (route) => {
      completeAttempts += 1;
      expect(route.request().method()).toBe("POST");
      expect(route.request().headers()["content-type"]).toBe("application/json");
      const body = route.request().postDataJSON() as { operationId: string };
      expect(body).toEqual({ operationId: body.operationId });
      completeBodies.push(body);
      session.lifecycle = lifecycleReceipt(
        body.operationId,
        session.id,
        "complete",
        "pending",
        completeAttempts * 2 - 1,
      );
      if (completeAttempts === 1) {
        session.lifecycle = lifecycleReceipt(body.operationId, session.id, "complete", "failed", 2);
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({
            code: "github_pr_check_unavailable",
            sessionId: session.id,
            rateLimited: true,
            lifecycle: session.lifecycle,
            pr: {
              number: 42,
              repo: "test/repo",
              url: "https://github.com/test/repo/pull/42",
            },
          }),
        });
        return;
      }
      session.status = "completed";
      session.state = "stopped";
      session.runtimeAlive = false;
      session.lifecycle = lifecycleReceipt(
        body.operationId,
        session.id,
        "complete",
        "succeeded",
        4,
      );
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(session),
      });
    });

    await page.goto(`/sessions/${session.id}`);
    await clickSessionAction(page, "Close Session");

    const dialog = page.getByRole("dialog", { name: "GitHub PR Check Unavailable" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Retry PR Check" }).click();

    await expect.poll(() => completeAttempts).toBe(2);
    expect(completeBodies).toEqual([
      { operationId: completeBodies[0].operationId },
      { operationId: completeBodies[1].operationId },
    ]);
    expect(completeBodies[1].operationId).not.toBe(completeBodies[0].operationId);
  });

  test("desktop entry opens the unavailable Terminal when completed", async ({ page }) => {
    const session = makeCompletedSession({ id: "detail-s2-6" });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    const terminal = page.getByRole("tabpanel", { name: "Terminal", exact: true });
    await expect(terminal).toContainText("Terminal unavailable");
    await expect(terminal.getByTestId("direct-terminal-surface")).toHaveCount(0);
  });

  test("Edit & Respawn accepts pasted images and forwards startup image selections", async ({
    page,
  }) => {
    let respawnBody: Record<string, unknown> | null = null;
    const session = makeCompletedSession({
      id: "detail-s2-respawn-1",
      prompt: "Retry with screenshot",
      startupAttachmentIds: ["1715000000000-source.png"],
      artifacts: [
        {
          id: "1715000000000-source.png",
          name: "1715000000000-source.png",
          size: 12,
          mimeType: "image/png",
          kind: "image",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
      ],
    });
    await mockSessionDetail(page, session);
    await mockSessionDetail(page, makeSpawningSession({ id: "detail-s2-respawn-next" }));
    await page.route(`**/api/sessions/${session.id}/respawn`, async (route) => {
      respawnBody = (route.request().postDataJSON() as Record<string, unknown>) ?? null;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(makeSpawningSession({ id: "detail-s2-respawn-next" })),
      });
    });
    await mockAgentModels(page, {
      claude: [{ id: "opus", label: "Opus" }],
    });
    await mockSpawnDefaults(page);
    await page.goto(`/sessions/${session.id}`);

    await page.getByRole("button", { name: "Edit and respawn", exact: true }).click();
    const respawnDialog = page.getByRole("dialog", { name: "Respawn", exact: true });
    await expect(respawnDialog.getByRole("button", { name: "Respawn agent" })).toContainText(
      "Opus",
    );
    await expect(respawnDialog.getByRole("button", { name: "Attach file" })).toBeVisible();
    const textarea = respawnDialog.getByRole("textbox", { name: "Respawn prompt" });
    await expect(textarea).toHaveValue("Retry with screenshot");
    await textarea.fill("Retry with a fresh screenshot");
    await textarea.evaluate((textarea) => {
      const dt = new DataTransfer();
      dt.items.add(new File(["PNG"], "respawn.png", { type: "image/png" }));
      textarea.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    await expect(respawnDialog.getByRole("button", { name: "Remove respawn.png" })).toBeVisible();
    const respawnSubmit = respawnDialog.getByRole("button", { name: /^respawn$/i });
    await expect(respawnSubmit).toBeEnabled();
    await respawnSubmit.click();
    await page.waitForURL("**/sessions/detail-s2-respawn-next");

    expect(respawnBody).toMatchObject({
      prompt: "Retry with a fresh screenshot",
      startupAttachmentIds: ["1715000000000-source.png"],
      attachments: [{ name: "respawn.png", data: expect.any(String) }],
    });
  });

  test("Edit & Respawn clear button resets the prompt", async ({ page }) => {
    const session = makeCompletedSession({
      id: "detail-s2-respawn-clear",
      prompt: "Retry with screenshot",
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    await page.getByRole("button", { name: "Edit and respawn", exact: true }).click();
    const textarea = page.getByRole("textbox", { name: "Respawn prompt" });
    await expect(textarea).toHaveValue("Retry with screenshot");
    await page.getByRole("button", { name: "Clear respawn prompt" }).click();

    await expect(textarea).toHaveValue("");
    await expect(textarea).toBeFocused();
  });

  test("Respawn composer offers typed slash suggestions, history, and hotkey submit", async ({
    page,
  }) => {
    const session = makeCompletedSession({
      id: "detail-s2-respawn-footer",
      prompt: "Retry with screenshot",
    });
    await mockSessionDetail(page, session);
    await page.route("**/slash-commands?*", (route) =>
      route.fulfill({ json: { commands: [], skills: [], agents: [] } }),
    );
    await page.goto(`/sessions/${session.id}`);

    await page.getByRole("button", { name: "Edit and respawn", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Respawn", exact: true });
    await dialog.getByRole("textbox", { name: "Respawn prompt" }).fill("/");
    await expect(dialog.getByRole("listbox", { name: "Slash suggestions" })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "History" })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Respawn", exact: true })).toContainText(
      "⌘ + ⏎",
    );
  });

  test("Desk agent composer offers typed slash suggestions, history, close, and hotkey submit", async ({
    page,
  }) => {
    const session = makeWorkingSession({ id: "detail-s2-desk-footer", worktree: true });
    await mockSessionDetail(page, session);
    await page.route("**/slash-commands?*", (route) =>
      route.fulfill({ json: { commands: [], skills: [], agents: [] } }),
    );
    await page.goto(`/sessions/${session.id}`);

    await clickSessionAction(page, "Add agent to desk");
    const deskModal = page.getByRole("dialog", { name: "Desk agent", exact: true });
    await deskModal.getByRole("textbox", { name: "Desk agent prompt" }).fill("/");
    await expect(deskModal.getByRole("listbox", { name: "Slash suggestions" })).toBeVisible();
    await expect(deskModal.getByRole("button", { name: "History" })).toBeVisible();
    await expect(deskModal.getByRole("button", { name: "Close", exact: true })).toBeVisible();
    await expect(deskModal.getByRole("button", { name: /^spawn$/i })).toContainText("⌘ + ⏎");
  });

  test("Handoff modal sends agent, model, and optional notes", async ({ page }) => {
    let handoffBody: Record<string, unknown> | null = null;
    const session = makeWorkingSession({
      id: "detail-s2-handoff-1",
      agent: "codex",
      model: "codex-model-id",
      workspaceExists: true,
    });
    const handedOff = makeSpawningSession({ id: "detail-s2-handoff-next", agent: "cursor" });
    await mockSessionDetail(page, session);
    await mockSessionDetail(page, handedOff);
    await mockSessionConversation(page, session.id, "working");
    await mockAgentModels(page, {
      claude: [{ id: "opus", label: "Opus" }],
      cursor: [{ id: "composer-2.5", label: "Composer 2.5" }],
    });
    await mockSpawnDefaults(page);
    await page.route(`**/api/sessions/${session.id}/handoff`, async (route) => {
      handoffBody = (route.request().postDataJSON() as Record<string, unknown>) ?? null;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(handedOff),
      });
    });
    await page.goto(`/sessions/${session.id}`);

    await clickSessionAction(page, "Handoff to another agent");
    const handoffAgent = page.getByRole("combobox", { name: "Handoff agent" });
    await expect(handoffAgent).toHaveValue("claude");
    // Handing off to a different agent (default) never carries the source
    // session's model: the control resolves that agent's own catalog.
    await expect(page.getByRole("button", { name: "Handoff model" })).toHaveText(/Opus/);
    await handoffAgent.selectOption("cursor");
    await expect(page.getByRole("button", { name: "Handoff model" })).toHaveText(/Composer 2.5/);
    await page.getByRole("textbox", { name: "Handoff notes" }).fill("Continue from codex");
    const handoffSubmit = page.getByRole("button", { name: /^handoff$/i }).last();
    await expect(handoffSubmit).toBeEnabled();
    await handoffSubmit.click();

    await expect(page).toHaveURL(/\/sessions\/detail-s2-handoff-next/);
    expect(handoffBody).toMatchObject({
      agent: "cursor",
      model: "composer-2.5",
      notes: "Continue from codex",
    });
  });

  test("desktop Handoff Cancel returns focus after one held refusal", async ({ page }) => {
    await page.setViewportSize({ width: 744, height: 1000 });
    let calls = 0;
    let body: Record<string, unknown> | null = null;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session = makeWorkingSession({ id: "detail-handoff-return-focus", agent: "codex" });
    await mockSessionDetail(page, session);
    await mockAgentModels(page, { claude: [{ id: "fixture-target", label: "Fixture target" }] });
    await mockSpawnDefaults(page);
    await page.route(`**/api/sessions/${session.id}/handoff`, async (route) => {
      calls += 1;
      body = route.request().postDataJSON() as Record<string, unknown>;
      await held;
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: "Fixture handoff refusal" }),
      });
    });
    await page.goto(`/sessions/${session.id}`);
    const origin = page.getByRole("button", { name: "Agent actions", exact: true });
    await origin.focus();
    await origin.press("ArrowDown");
    await page
      .getByRole("menuitem", { name: "Handoff to another agent", exact: true })
      .press("Enter");
    const dialog = page.getByRole("dialog", { name: "Handoff", exact: true });
    const agent = dialog.getByRole("combobox", { name: "Handoff agent" });
    await expect(agent).toHaveValue("claude");
    await expect(dialog.getByRole("button", { name: "Handoff model" })).toHaveText(
      /Fixture target/,
    );
    const notes = dialog.getByRole("textbox", { name: "Handoff notes" });
    await notes.fill("Retain handoff notes");
    await dialog.getByRole("button", { name: /^handoff$/i }).click();
    await expect.poll(() => calls).toBe(1);
    await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeDisabled();
    release();
    await expect(page.getByText("Fixture handoff refusal")).toBeVisible();
    await expect(notes).toHaveValue("Retain handoff notes");
    await expect(agent).toHaveValue("claude");
    expect(body).toMatchObject({
      agent: "claude",
      model: "fixture-target",
      notes: "Retain handoff notes",
    });
    await expect(origin).not.toBeFocused();
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(origin).toBeFocused();
    await expect(origin).toHaveAttribute("aria-expanded", "false");
    expect(calls).toBe(1);
  });

  for (const planMode of [false, true]) {
    test(`Desk agent modal sends fixed context, model, branch and ${planMode ? "plan" : "steps"}`, async ({
      page,
    }) => {
      let spawnBody: Record<string, unknown> | null = null;
      const session = makeWorkingSession({
        id: "detail-s2-desk-spawn-1",
        project: "fixed-project",
        branch: "feature/current-session",
        worktree: true,
      });
      const spawned = makeSpawningSession({ id: "detail-s2-desk-spawn-next" });
      await mockSessionDetail(page, session);
      await mockSessionDetail(page, spawned);
      await page.route("**/api/spawn", async (route) => {
        spawnBody = (route.request().postDataJSON() as Record<string, unknown>) ?? null;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(spawned),
        });
      });
      await mockAgentModels(page, {
        claude: [{ id: "opus", label: "Opus" }],
      });
      await mockSpawnDefaults(page);
      await page.goto(`/sessions/${session.id}`);

      await clickSessionAction(page, "Add agent to desk");
      const deskDialog = page.getByRole("dialog", { name: "Desk agent", exact: true });
      await expect(deskDialog.getByRole("button", { name: "Spawn project" })).toHaveCount(0);
      const modelButton = deskDialog.getByRole("button", { name: "Desk spawn agent" });
      await expect(modelButton).toContainText("Opus");
      const models = await openSpawnModelMenu(page, "Desk spawn agent");
      await models.getByRole("menuitemradio", { name: /^Opus\b/ }).click();
      await closeSpawnPanel(page, models);
      await deskDialog.getByRole("textbox", { name: "Desk agent prompt" }).fill("Spawn helper");
      const options = await openSpawnOptions(page);
      await expect(options.getByRole("group", { name: "Workspace mode" })).toHaveCount(0);
      await expect(options.getByRole("textbox", { name: "branch name" })).toHaveValue(
        "feature/current-session",
      );

      const addStep = options.getByRole("button", { name: "Add follow-up", exact: true });
      if (planMode) {
        await options.getByRole("checkbox", { name: "Plan" }).check();
        await expect(addStep).toBeDisabled();
      } else {
        await addStep.click();
        await options.getByRole("textbox", { name: "Step 1" }).fill("Inspect failing test");
        await addStep.click();
        await options.getByRole("textbox", { name: "Step 2" }).fill("Patch focused fix");
      }
      await closeSpawnPanel(page, options);
      const spawnSubmit = deskDialog.getByRole("button", { name: /^spawn$/i });
      await expect(spawnSubmit).toBeEnabled();
      await spawnSubmit.click();

      await expect(page).toHaveURL(/\/sessions\/detail-s2-desk-spawn-next/);
      expect(spawnBody).toMatchObject({
        projectId: "fixed-project",
        prompt: "Spawn helper",
        agent: "claude",
        model: "opus",
        reuseWorkspaceSessionId: session.id,
        overrides: { worktree: true },
        branch: "feature/current-session",
      });
      if (planMode) {
        expect(spawnBody).toHaveProperty("planMode", true);
        expect(spawnBody).not.toHaveProperty("steps");
      } else {
        expect(spawnBody).toHaveProperty("steps", ["Inspect failing test", "Patch focused fix"]);
        expect(spawnBody).not.toHaveProperty("planMode");
      }
    });
  }

  test("Desk agent clear button resets the prompt", async ({ page }) => {
    const session = makeWorkingSession({ id: "detail-s2-desk-clear" });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    await clickSessionAction(page, "Add agent to desk");
    const textarea = page.getByRole("textbox", { name: "Desk agent prompt" });
    await textarea.fill("Prompt to clear");
    await page.getByRole("button", { name: "Clear desk agent prompt" }).click();

    await expect(textarea).toHaveValue("");
    await expect(textarea).toBeFocused();
  });

  test("Desk agent modal allows attachment-only spawn and preserves failed input", async ({
    page,
  }) => {
    let spawnBody: Record<string, unknown> | null = null;
    const session = makeWorkingSession({ id: "detail-s2-desk-attach-1" });
    await mockSessionDetail(page, session);
    await page.route("**/api/spawn", async (route) => {
      spawnBody = (route.request().postDataJSON() as Record<string, unknown>) ?? null;
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "spawn failed" }),
      });
    });
    await mockAgentModels(page, {
      claude: [{ id: "opus", label: "Opus" }],
    });
    await mockSpawnDefaults(page);
    await page.goto(`/sessions/${session.id}`);

    await clickSessionAction(page, "Add agent to desk");
    const deskDialog = page.getByRole("dialog", { name: "Desk agent", exact: true });
    await expect(deskDialog.getByRole("button", { name: "Desk spawn agent" })).toContainText(
      "Opus",
    );
    const textarea = page.getByRole("textbox", { name: "Desk agent prompt" });
    await textarea.evaluate((element) => {
      const dt = new DataTransfer();
      dt.items.add(new File(["PNG"], "desk.png", { type: "image/png" }));
      element.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    const attachment = deskDialog.getByRole("button", { name: "Remove desk.png" });
    await expect(attachment).toBeVisible();
    const spawnSubmit = deskDialog.getByRole("button", { name: /^spawn$/i });
    await expect(spawnSubmit).toBeEnabled();
    await spawnSubmit.click();

    await expect(deskDialog).toBeVisible();
    await expect(textarea).toHaveValue("");
    await expect(attachment).toBeVisible();
    expect(spawnBody).toMatchObject({
      projectId: "test-project",
      prompt: "",
      reuseWorkspaceSessionId: session.id,
      attachments: [{ name: "desk.png", data: expect.any(String) }],
      overrides: { worktree: true },
    });
  });

  test("Desk agent rapid repeat submit sends one spawn request", async ({ page }) => {
    let spawnCalls = 0;
    let releaseSpawn: (() => void) | null = null;
    const session = makeWorkingSession({ id: "detail-s2-desk-single-1" });
    const spawned = makeSpawningSession({ id: "detail-s2-desk-single-next" });
    await mockSessionDetail(page, session);
    await mockSessionDetail(page, spawned);
    await page.route("**/api/spawn", async (route) => {
      spawnCalls += 1;
      await new Promise<void>((resolve) => {
        releaseSpawn = resolve;
      });
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(spawned),
      });
    });
    await mockAgentModels(page, {
      claude: [{ id: "opus", label: "Opus" }],
    });
    await mockSpawnDefaults(page);
    await page.goto(`/sessions/${session.id}`);

    await clickSessionAction(page, "Add agent to desk");
    const deskDialog = page.getByRole("dialog", { name: "Desk agent", exact: true });
    await expect(deskDialog.getByRole("button", { name: "Desk spawn agent" })).toContainText(
      "Opus",
    );
    await page.getByRole("textbox", { name: "Desk agent prompt" }).fill("Spawn once");
    const spawnSubmit = deskDialog.getByRole("button", { name: /^spawn$/i });
    await expect(spawnSubmit).toBeEnabled();
    await spawnSubmit.dblclick();

    await expect.poll(() => spawnCalls).toBe(1);
    releaseSpawn?.();
    await expect(page).toHaveURL(/\/sessions\/detail-s2-desk-single-next/);
  });

  test("desktop Desk agent Close returns focus after one held quota refusal", async ({ page }) => {
    await page.setViewportSize({ width: 744, height: 1000 });
    let spawnCalls = 0;
    let releaseSpawn!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseSpawn = resolve;
    });
    const session = makeWorkingSession({ id: "detail-desk-return-focus" });
    await mockSessionDetail(page, session);
    await mockAgentModels(page, { claude: [{ id: "opus", label: "Opus" }] });
    await mockSpawnDefaults(page);
    await page.route("**/api/spawn", async (route) => {
      spawnCalls += 1;
      await held;
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          code: "account_cooldown",
          provider: "claude",
          error: "Fixture cooldown",
          cooldownUntil: null,
        }),
      });
    });
    await page.goto(`/sessions/${session.id}`);
    const origin = page.getByRole("button", { name: "Desk actions", exact: true });
    await origin.focus();
    await origin.press("ArrowDown");
    await page.getByRole("menuitem", { name: "Spawn agent", exact: true }).press("Enter");
    const dialog = page.getByRole("dialog", { name: "Desk agent", exact: true });
    const prompt = dialog.getByRole("textbox", { name: "Desk agent prompt" });
    await prompt.fill("Retain fixture draft");
    const submit = dialog.getByRole("button", { name: /^spawn$/i });
    await expect(submit).toBeEnabled();
    await submit.click();
    await expect.poll(() => spawnCalls).toBe(1);
    await expect(dialog.getByRole("button", { name: "Close", exact: true })).toBeDisabled();
    releaseSpawn();
    await expect(dialog.getByRole("button", { name: "Spawn anyway" })).toBeVisible();
    await expect(prompt).toHaveValue("Retain fixture draft");
    await expect(origin).not.toBeFocused();
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(origin).toBeFocused();
    await expect(origin).toHaveAttribute("aria-expanded", "false");
    expect(spawnCalls).toBe(1);
  });

  test("link workspace access entries are visible when configured", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-s2-7",
      workspaceAccess: {
        items: [
          {
            label: "Web IDE",
            kind: "link",
            value: "https://code.example.com/?folder=%2Ftmp%2Fworktrees%2Fdetail-s2-7",
          },
        ],
      },
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    await revealDetails(page, "Runtime & Access");
    await expect(page.getByText("Workspace Access")).toBeVisible();
    await expect(page.getByRole("link", { name: /^open web ide$/i })).toHaveAttribute(
      "href",
      "https://code.example.com/?folder=%2Ftmp%2Fworktrees%2Fdetail-s2-7",
    );
  });
});

// S2a: Logs modal
test.describe("S2a: Logs modal", () => {
  test("shows a 404 warning with a wrapped message and keyboard controls", async ({
    page,
  }, testInfo) => {
    const session = makeWorkingSession({ id: "detail-s2a-error-404" });
    const message = `No retained pane for runtime ${"x".repeat(400)}`;
    await page.setViewportSize({ width: 360, height: 780 });
    await mockSessionDetail(page, session);
    await mockSessionConversation(page, session.id, "waiting");
    let releaseLoading!: () => void;
    const loadingPending = new Promise<void>((resolve) => {
      releaseLoading = resolve;
    });
    await page.route(`**/api/sessions/${session.id}/logs`, async (route) => {
      await loadingPending;
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ error: message }),
      });
    });

    await page.goto(`/sessions/${session.id}`);
    await clickSessionAction(page, "Logs");
    const dialog = page.getByRole("dialog", { name: `Logs ${session.id}` });
    await expect(dialog.getByText("No Spur log entries yet.")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("logs-loading.png") });
    releaseLoading();
    const alert = dialog.getByRole("alert");
    await expect(alert).toContainText("Logs unavailable · HTTP 404");
    await expect(alert).toContainText(message);
    await expect(dialog.getByText("No Spur log entries yet.")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      360,
    );
    const widths = await alert.evaluate((element) => ({
      alert: [element.scrollWidth, element.clientWidth],
      body: [element.parentElement?.scrollWidth ?? 0, element.parentElement?.clientWidth ?? 0],
    }));
    expect(widths.alert[0]).toBeLessThanOrEqual(widths.alert[1]);
    expect(widths.body[0]).toBeLessThanOrEqual(widths.body[1]);
    const retry = dialog.getByRole("button", { name: "Retry" });
    await retry.focus();
    await page.keyboard.press("Shift+Tab");
    await expect(dialog.getByRole("button", { name: "Close logs" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(retry).toBeFocused();
    await page.screenshot({ path: testInfo.outputPath("logs-404-mobile.png") });
  });

  test("shows a 502 error while Retry is pending, then the empty 200 state", async ({
    page,
  }, testInfo) => {
    const session = makeWorkingSession({ id: "detail-s2a-error-502" });
    await mockSessionDetail(page, session);
    await mockSessionConversation(page, session.id, "waiting");
    let releaseRetry!: () => void;
    const retryPending = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });
    let request = 0;
    await page.route(`**/api/sessions/${session.id}/logs`, async (route) => {
      request += 1;
      if (request === 1) {
        await route.fulfill({
          status: 502,
          contentType: "application/json",
          body: JSON.stringify({ error: "Failed to capture retained pane for service api" }),
        });
        return;
      }
      await retryPending;
      await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
    });

    await page.goto(`/sessions/${session.id}`);
    await clickSessionAction(page, "Logs");
    const dialog = page.getByRole("dialog", { name: `Logs ${session.id}` });
    await expect(dialog.getByRole("alert")).toContainText("Logs unavailable · HTTP 502");
    await expect(dialog.getByRole("alert")).toContainText(
      "Failed to capture retained pane for service api",
    );
    await page.screenshot({ path: testInfo.outputPath("logs-502.png") });
    await dialog.getByRole("button", { name: "Retry" }).click();
    await expect(dialog.getByRole("button", { name: "Retrying…" })).toBeDisabled();
    await expect(dialog.getByRole("alert")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("logs-retrying.png") });
    releaseRetry();
    await expect(dialog.getByText("No Spur log entries yet.")).toBeVisible();
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("logs-empty.png") });
  });

  test("clears prior rows when reopening Logs returns 404", async ({ page }, testInfo) => {
    const session = makeWorkingSession({ id: "detail-s2a-reopen-404" });
    await mockSessionDetail(page, session);
    await mockSessionConversation(page, session.id, "waiting");
    let request = 0;
    await page.route(`**/api/sessions/${session.id}/logs`, (route) => {
      request += 1;
      void route.fulfill({
        status: request === 1 ? 200 : 404,
        contentType: "application/json",
        body:
          request === 1
            ? JSON.stringify([
                {
                  timestamp: "2026-10-16T00:00:00.000Z",
                  event: "service.output",
                  level: "info",
                  message: "OLD_LOG_ROW",
                },
              ])
            : JSON.stringify({ error: "No retained pane for runtime api" }),
      });
    });

    await page.goto(`/sessions/${session.id}`);
    await clickSessionAction(page, "Logs");
    const dialog = page.getByRole("dialog", { name: `Logs ${session.id}` });
    await expect(dialog.getByText("OLD_LOG_ROW")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("logs-rows.png") });
    await dialog.getByRole("button", { name: "Close logs" }).click();
    await clickSessionAction(page, "Logs");
    await expect(dialog.getByRole("alert")).toContainText("No retained pane for runtime api");
    await expect(dialog.getByText("OLD_LOG_ROW")).toHaveCount(0);
  });

  test("hides automatic history snapshot download in the default agent view", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-s2a-1",
      artifacts: [
        {
          id: "agent-history-2026-04-02T10-01-00-000Z-waiting-to-needs_input.jsonl",
          name: "agent-history-2026-04-02T10-01-00-000Z-waiting-to-needs_input.jsonl",
          size: 2200,
          mimeType: "application/octet-stream",
          kind: "download",
          origin: "automatic",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
      ],
    });
    await mockSessionDetail(page, session);
    await mockSessionConversation(page, session.id, "waiting");
    await mockSessionLogs(page, session.id, [
      {
        timestamp: "2026-04-02T10:01:00.000Z",
        event: "session.state.transition",
        level: "info",
        message: "Status changed from waiting to needs_input",
        details: {
          fromState: "waiting",
          toState: "needs_input",
          source: "jsonl",
          historyArtifactId: "agent-history-2026-04-02T10-01-00-000Z-waiting-to-needs_input.jsonl",
        },
      },
      {
        timestamp: "2026-04-02T10:01:10.000Z",
        event: "session.input.received",
        level: "info",
        message: "Fix the failing test",
        details: {
          inputKind: "send_message",
          source: "send_direct",
          text: "Fix the failing test",
          attachments: [{ id: "upload.png", name: "upload.png" }],
        },
      },
    ]);

    await page.goto(`/sessions/${session.id}`);
    await clickSessionAction(page, "Logs");

    await expect(page.getByRole("dialog", { name: `Logs ${session.id}` })).toBeVisible();
    await expect(
      page
        .getByRole("dialog", { name: `Logs ${session.id}` })
        .getByText("waiting", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("needs input")).toBeVisible();
    await expect(page.getByText("source jsonl")).toBeVisible();
    await expect(page.getByText("User input")).toBeVisible();
    await expect(page.getByText("send message")).toBeVisible();
    await expect(page.getByText("Fix the failing test")).toBeVisible();
    await expect(page.getByText("Attachment upload.png")).toBeVisible();
    await expect(page.getByRole("link", { name: /history snapshot/i })).toHaveCount(0);
  });

  test("shows automatic history snapshot download after switching to system artifacts", async ({
    page,
  }) => {
    const session = makeWorkingSession({
      id: "detail-s2a-2",
      artifacts: [
        {
          id: "agent-output.txt",
          name: "agent-output.txt",
          size: 3200,
          mimeType: "text/plain; charset=utf-8",
          kind: "download",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
        {
          id: "agent-history-2026-04-02T10-01-00-000Z-waiting-to-needs_input.jsonl",
          name: "agent-history-2026-04-02T10-01-00-000Z-waiting-to-needs_input.jsonl",
          size: 2200,
          mimeType: "application/octet-stream",
          kind: "download",
          origin: "automatic",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
      ],
    });
    await mockSessionDetail(page, session);
    await mockSessionConversation(page, session.id, "waiting");
    await mockSessionLogs(page, session.id, [
      {
        timestamp: "2026-04-02T10:01:00.000Z",
        event: "session.state.transition",
        level: "info",
        message: "Status changed from waiting to needs_input",
        details: {
          fromState: "waiting",
          toState: "needs_input",
          source: "jsonl",
          historyArtifactId: "agent-history-2026-04-02T10-01-00-000Z-waiting-to-needs_input.jsonl",
        },
      },
    ]);

    await page.goto(`/sessions/${session.id}`);
    await showArtifacts(page);
    await page.getByRole("button", { name: "System (1)" }).click();
    await clickSessionAction(page, "Logs");

    await expect(page.getByRole("dialog", { name: `Logs ${session.id}` })).toBeVisible();
    await expect(page.getByRole("link", { name: /history snapshot/i })).toHaveAttribute(
      "href",
      `/api/sessions/${session.id}/artifacts/agent-history-2026-04-02T10-01-00-000Z-waiting-to-needs_input.jsonl`,
    );
  });

  test("keeps automatic history snapshot download hidden in attached artifacts", async ({
    page,
  }) => {
    const session = makeWorkingSession({
      id: "detail-s2a-3",
      artifacts: [
        {
          id: "upload.png",
          name: "upload.png",
          size: 1400,
          mimeType: "image/png",
          kind: "image",
          origin: "intentional",
          addedByUser: true,
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
        {
          id: "agent-history-2026-04-02T10-01-00-000Z-waiting-to-needs_input.jsonl",
          name: "agent-history-2026-04-02T10-01-00-000Z-waiting-to-needs_input.jsonl",
          size: 2200,
          mimeType: "application/octet-stream",
          kind: "download",
          origin: "automatic",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
      ],
    });
    await mockSessionDetail(page, session);
    await mockSessionConversation(page, session.id, "waiting");
    await mockSessionLogs(page, session.id, [
      {
        timestamp: "2026-04-02T10:01:00.000Z",
        event: "session.state.transition",
        level: "info",
        message: "Status changed from waiting to needs_input",
        details: {
          fromState: "waiting",
          toState: "needs_input",
          source: "jsonl",
          historyArtifactId: "agent-history-2026-04-02T10-01-00-000Z-waiting-to-needs_input.jsonl",
        },
      },
    ]);

    await page.goto(`/sessions/${session.id}`);
    await showArtifacts(page);
    await page.getByRole("button", { name: "Attached (1)" }).click();
    await clickSessionAction(page, "Logs");

    await expect(page.getByRole("dialog", { name: `Logs ${session.id}` })).toBeVisible();
    await expect(page.getByRole("link", { name: /history snapshot/i })).toHaveCount(0);
  });
});

// S2b: Conversation dialog
test.describe("S2b: Conversation dialog", () => {
  async function expectPhoneChatFits(chat: Locator, ...content: Locator[]) {
    const page = chat.page();
    for (const target of [
      page.locator("body"),
      page.getByRole("main"),
      chat,
      chat.getByTestId("conversation-scroll"),
      ...content,
    ]) {
      const widths = await target.evaluate((node) => ({
        client: node.clientWidth,
        scroll: node.scrollWidth,
        viewport: window.innerWidth,
      }));
      expect(widths.client, target.toString()).toBeGreaterThan(0);
      expect(widths.client, target.toString()).toBeLessThanOrEqual(widths.viewport);
      expect(widths.scroll, target.toString()).toBe(widths.client);
    }
  }

  test("older-page loading belongs to the pending request", async ({ page }) => {
    const session = makeWorkingSession({ id: "detail-older-owner", state: "waiting" });
    await mockSessionDetail(page, session);
    let releaseOlder = () => {};
    const olderGate = new Promise<void>((resolve) => {
      releaseOlder = resolve;
    });
    await page.route(`**/api/sessions/${session.id}/conversation*`, async (route) => {
      const older = new URL(route.request().url()).searchParams.get("from") === "100";
      if (older) await olderGate;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          state: "waiting",
          startIndex: older ? 100 : 200,
          totalEntries: 500,
          hasMore: true,
          messages: Array.from({ length: 100 }, (_, index) => ({
            role: "user",
            text: `${older ? "older" : "tail"} message ${index}`,
            timestampMs: index + 1,
          })),
        }),
      });
    });
    try {
      await page.goto(`/sessions/${session.id}`);
      await selectSessionChat(page);
      await expect(page.getByText("tail message 99", { exact: true })).toBeVisible();
      const scroll = page.getByTestId("conversation-scroll");
      const requested = page.waitForRequest((request) =>
        request.url().endsWith(`/api/sessions/${session.id}/conversation?from=100`),
      );
      await scroll.evaluate((element) => {
        element.scrollTop = 0;
        element.dispatchEvent(new Event("scroll"));
      });
      await requested;
      await expect(page.getByLabel("Loading older messages")).toBeVisible();
      releaseOlder();
      await expect(page.getByText("older message 0", { exact: true })).toBeVisible();
      await expect(page.getByLabel("Loading older messages")).toHaveCount(0);
      const resumed = page.waitForRequest((request) =>
        request.url().endsWith(`/api/sessions/${session.id}/conversation`),
      );
      await scroll.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
        element.dispatchEvent(new Event("scroll"));
      });
      await resumed;
      await expect(page.getByText("tail message 99", { exact: true })).toBeVisible();
      await expect(page.getByLabel("Loading older messages")).toHaveCount(0);
    } finally {
      releaseOlder();
    }
  });

  test("long unbroken dialog and queued tokens hard-wrap on mobile without horizontal overflow", async ({
    page,
  }) => {
    const longToken = "supercalifragilisticexpialidocious".repeat(12);
    const session = makeWorkingSession({
      id: "detail-s2b-1",
      queuedMessages: {
        messages: [longToken],
        awaitingPrompt: false,
      },
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await mockSessionDetail(page, session);
    await mockSessionConversationPayload(page, session.id, {
      messages: [
        { role: "user", text: "Prompt", timestampMs: 1 },
        { role: "assistant", text: longToken, timestampMs: 2 },
      ],
      durationMs: 60_000,
      state: "waiting",
    });
    await page.goto(`/sessions/${session.id}`);
    const chat = await openPhonePane(page, "Chat");
    await expect(chat.getByRole("heading", { name: /dialog/i })).toBeVisible();
    await expect(chat.getByRole("heading", { name: /queued messages/i })).toBeVisible();
    await expect(chat.getByText(longToken, { exact: true })).toHaveCount(2);
    await expectPhoneChatFits(chat, chat.getByRole("list", { name: "Queued messages list" }));
  });

  test("wide dialog code blocks and tables stay within the mobile viewport width", async ({
    page,
  }) => {
    // Code and tables may scroll internally. The transcript and Chat pane must not.
    const wideCodeLine = `const payload = "${"x".repeat(180)}";`;
    const wideTable = [
      `| ${"alpha".repeat(6)} | ${"bravo".repeat(6)} |`,
      "| --- | --- |",
      "| 1 | 2 |",
    ].join("\n");
    const session = makeWorkingSession({ id: "detail-s2b-wide-content" });

    await page.setViewportSize({ width: 390, height: 844 });
    await mockSessionDetail(page, session);
    await mockSessionConversationPayload(page, session.id, {
      messages: [
        { role: "assistant", text: `\`\`\`\n${wideCodeLine}\n\`\`\``, timestampMs: 1 },
        { role: "assistant", text: wideTable, timestampMs: 2 },
      ],
      durationMs: 60_000,
      state: "waiting",
    });
    await page.goto(`/sessions/${session.id}`);
    const chat = await openPhonePane(page, "Chat");
    await expect(chat.getByRole("heading", { name: /dialog/i })).toBeVisible();
    await expect(chat.getByText("const payload", { exact: false })).toBeVisible();
    await expect(chat.getByRole("table")).toBeVisible();
    await expectPhoneChatFits(chat);
  });

  test("long unbroken dialog and queued tokens hard-wrap on desktop without horizontal overflow", async ({
    page,
  }) => {
    const longToken = "supercalifragilisticexpialidocious".repeat(12);
    const session = makeWorkingSession({
      id: "detail-s2b-2",
      queuedMessages: {
        messages: [longToken],
        awaitingPrompt: false,
      },
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await mockSessionDetail(page, session);
    await mockSessionConversationPayload(page, session.id, {
      messages: [
        { role: "user", text: "Prompt", timestampMs: 1 },
        { role: "assistant", text: longToken, timestampMs: 2 },
      ],
      durationMs: 60_000,
      state: "waiting",
    });
    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    await expect(page.getByRole("heading", { name: /dialog/i })).toBeVisible();
    await expect(page.getByRole("heading", { name: /queued messages/i })).toBeVisible();

    const layout = await page.evaluate(() => {
      const main = document.querySelector("main");
      return {
        bodyScrollWidth: document.body.scrollWidth,
        bodyClientWidth: document.body.clientWidth,
        mainScrollWidth: main?.scrollWidth ?? null,
        mainClientWidth: main?.clientWidth ?? null,
      };
    });

    expect(layout.bodyScrollWidth).toBe(layout.bodyClientWidth);
    expect(layout.mainScrollWidth).toBe(layout.mainClientWidth);

    const dialogOverflowX = await page.evaluate(() => {
      const heading = Array.from(document.querySelectorAll("h2")).find((h) =>
        /dialog/i.test(h.textContent ?? ""),
      );
      const container = heading?.parentElement?.querySelector(".overflow-x-hidden");
      return container ? getComputedStyle(container).overflowX : null;
    });
    expect(dialogOverflowX).toBe("hidden");
  });
});

// S3: Message section
test.describe("S3: Message section", () => {
  test("adopts a durable queue receipt without clearing an identical recomposed draft", async ({
    page,
  }, testInfo) => {
    const session = makeStoppedSession({
      id: "detail-cold-prompt",
      state: "stale",
      coldPromptAvailable: true,
    });
    const requests: unknown[] = [];
    let admit!: () => void;
    const admission = new Promise<void>((resolve) => {
      admit = resolve;
    });
    await mockSessionDetail(page, session);
    await page.route(`**/api/sessions/${session.id}/send`, async (route) => {
      requests.push(route.request().postDataJSON());
      await admission;
      session.queuedMessages = {
        messages: ["Continue the task"],
        awaitingPrompt: true,
        coldInputPending: true,
      };
      await route.fulfill({ json: { sessionId: session.id, queued: true } });
    });
    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    const composer = page.getByPlaceholder("Message...");
    const queue = page.getByRole("button", { name: /^queue$/i });
    await expect(composer).toBeVisible();
    await composer.fill("/status");
    await expect(queue).toBeDisabled();
    await composer.fill("Continue the task");
    await expect(page.getByRole("button", { name: /^send now$/i })).toBeDisabled();
    await expect(queue).toBeEnabled();
    if (process.env.SPUR_SESSION_ARTIFACTS_DIR)
      await page.screenshot({ path: testInfo.outputPath("cold-composer.png") });
    await queue.click();

    await expect(page.getByRole("button", { name: "Queueing message" })).toBeDisabled();
    await composer.clear();
    await composer.fill("Continue the task");
    admit();
    await expect(
      page.getByRole("list", { name: "Queued messages list" }).getByText("Continue the task"),
    ).toBeVisible();
    expect(requests).toEqual([{ message: "Continue the task", queue: true, wakeIfStopped: true }]);
    await expect(composer).toHaveValue("Continue the task");
    if (process.env.SPUR_SESSION_ARTIFACTS_DIR)
      await page.screenshot({ path: testInfo.outputPath("cold-queued.png") });
  });

  for (const acceptedAfterReceipt of [false, true]) {
    test(`reconciles a cold receipt during oversized attachment validation (later accepted file: ${acceptedAfterReceipt})`, async ({
      page,
    }) => {
      const session = makeStoppedSession({
        id: "detail-cold-attachment-validation",
        state: "stale",
        coldPromptAvailable: true,
      });
      let admit!: () => void;
      const admission = new Promise<void>((resolve) => {
        admit = resolve;
      });
      await mockSessionDetail(page, session);
      let sends = 0;
      let restores = 0;
      const removed: unknown[] = [];
      await page.route(`**/api/sessions/${session.id}/send`, async (route) => {
        sends += 1;
        await admission;
        session.queuedMessages = {
          messages: ["Continue the task", "Remove this follower"],
          awaitingPrompt: true,
          coldInputPending: true,
        };
        await route.fulfill({ json: { sessionId: session.id, queued: true } });
      });
      await page.route(`**/api/sessions/${session.id}/queue/remove`, (route) => {
        removed.push(route.request().postDataJSON());
        session.queuedMessages = {
          messages: ["Continue the task"],
          awaitingPrompt: true,
          coldInputPending: true,
        };
        return route.fulfill({ json: session });
      });
      await page.route(`**/api/sessions/${session.id}/restore`, (route) => {
        restores += 1;
        return route.fulfill({ json: session });
      });
      await page.addInitScript(() => {
        const read = FileReader.prototype.readAsDataURL;
        FileReader.prototype.readAsDataURL = function (blob) {
          if (blob instanceof File && blob.name === "large.txt") {
            document.addEventListener("release-large-file", () => read.call(this, blob), {
              once: true,
            });
          } else read.call(this, blob);
        };
      });
      await page.goto(`/sessions/${session.id}`);
      await selectSessionChat(page);
      const composer = page.getByPlaceholder("Message...");
      const dropFile = (oversized: boolean) =>
        composer.evaluate((element, oversized) => {
          const file = oversized
            ? new File([new Uint8Array(6 * 1024 * 1024)], "large.txt", { type: "text/plain" })
            : new File(["note"], "note.txt", { type: "text/plain" });
          const dataTransfer = new DataTransfer();
          dataTransfer.items.add(file);
          element.dispatchEvent(new DragEvent("drop", { bubbles: true, dataTransfer }));
        }, oversized);

      await composer.fill("Continue the task");
      await page.getByRole("button", { name: /^queue$/i }).click();
      await expect(page.getByRole("button", { name: "Queueing message" })).toBeDisabled();
      await dropFile(true);
      admit();
      await expect(
        page.getByRole("list", { name: "Queued messages list" }).getByText("Continue the task"),
      ).toBeVisible();
      if (!acceptedAfterReceipt) {
        const remove = page.getByRole("button", { name: "Remove queued message #2" });
        await expect(remove).toBeEnabled();
        await expect(page.getByRole("button", { name: /^queue$/i })).toBeDisabled();
        await composer.press("Meta+Enter");
        await remove.click();
        await expect.poll(() => removed).toEqual([{ message: "Remove this follower" }]);
        const restore = page.getByRole("button", { name: "Restore", exact: true });
        await expect(restore).toBeEnabled();
        await restore.click();
        await expect.poll(() => restores).toBe(1);
      }
      if (acceptedAfterReceipt) await dropFile(false);
      await page.evaluate(() => document.dispatchEvent(new Event("release-large-file")));
      if (acceptedAfterReceipt) {
        await expect(page.getByRole("button", { name: "Remove note.txt" })).toBeVisible();
      }
      await expect(composer).toHaveValue(acceptedAfterReceipt ? "Continue the task" : "");
      await expect(page.getByText(/Attachment "large.txt" is too large/)).toBeVisible();
      expect(sends).toBe(1);
    });
  }

  test("textarea visible when session accepts input", async ({ page }) => {
    const session = makeWorkingSession({ id: "detail-s3-1", runtimeAlive: true });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    await expect(page.getByPlaceholder("Message...")).toBeVisible();
  });

  test("Queue and Send now buttons are disabled when textarea is empty", async ({ page }) => {
    const session = makeWorkingSession({ id: "detail-s3-2", runtimeAlive: true });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    await expect(page.getByRole("button", { name: /^queue$/i })).toBeDisabled();
    await expect(page.getByRole("button", { name: /^send now$/i })).toBeDisabled();
  });

  test("slash button inserts a suggested command into the message composer", async ({ page }) => {
    const session = makeWorkingSession({ id: "detail-s3-slash", runtimeAlive: true });
    await mockSessionDetail(page, session);
    await page.route(`**/api/sessions/${session.id}/slash-commands`, (route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          agent: "claude",
          commands: [
            {
              id: "status",
              label: "/status",
              insertText: "/status",
              detail: "Show status",
              source: "built-in",
              kind: "command",
            },
          ],
          skills: [],
          agents: [],
        }),
      });
    });
    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    await page.getByRole("button", { name: "Slash" }).click();
    await page.getByRole("menuitem", { name: /\/status/i }).click();

    await expect(page.getByPlaceholder("Message...")).toHaveValue("/status");
  });

  test("message clear button resets the composer", async ({ page }) => {
    const session = makeWorkingSession({ id: "detail-s3-clear", runtimeAlive: true });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    const textarea = page.getByPlaceholder("Message...");
    await textarea.fill("Message to clear");
    await page.getByRole("button", { name: "Clear message" }).click();

    await expect(textarea).toHaveValue("");
    await expect(textarea).toBeFocused();
  });

  test("Not accepting input message when session is completed", async ({ page }) => {
    const session = makeCompletedSession({ id: "detail-s3-3" });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    await expect(page.getByText(/not accepting input/i)).toBeVisible();
  });

  test("drop image file shows thumbnail", async ({ page }) => {
    const session = makeWorkingSession({ id: "drop-1", runtimeAlive: true });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    const textarea = page.getByPlaceholder("Message...");
    await expect(textarea).toBeVisible();

    const dataTransfer = await page.evaluateHandle(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(["PNG"], "test.png", { type: "image/png" }));
      return dt;
    });
    await textarea.dispatchEvent("drop", { dataTransfer });

    await expect(page.locator('img[alt="test.png"]')).toBeVisible({ timeout: 5000 });
  });

  test("paste image shows thumbnail", async ({ page }) => {
    const session = makeWorkingSession({ id: "paste-1", runtimeAlive: true });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    const textarea = page.getByPlaceholder("Message...");
    await expect(textarea).toBeVisible();

    await textarea.evaluate((ta) => {
      const dt = new DataTransfer();
      dt.items.add(new File(["PNG"], "paste.png", { type: "image/png" }));
      const ev = new ClipboardEvent("paste", {
        clipboardData: dt,
        bubbles: true,
        cancelable: true,
      });
      ta.dispatchEvent(ev);
    });

    await expect(page.locator('img[alt="paste.png"]')).toBeVisible({ timeout: 5000 });
  });

  test("paste pdf shows file chip and sends attachment", async ({ page }) => {
    const session = makeWorkingSession({ id: "paste-pdf-1", runtimeAlive: true });
    await mockSessionDetail(page, session);
    let body: Record<string, unknown> | null = null;
    await page.route(`**/api/sessions/${session.id}/send`, async (route) => {
      body = (route.request().postDataJSON() as Record<string, unknown>) ?? null;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true }),
      });
    });
    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    const textarea = page.getByPlaceholder("Message...");
    await expect(textarea).toBeVisible();

    await textarea.evaluate((ta) => {
      const dt = new DataTransfer();
      dt.items.add(new File(["%PDF"], "report.pdf", { type: "application/pdf" }));
      const ev = new ClipboardEvent("paste", {
        clipboardData: dt,
        bubbles: true,
        cancelable: true,
      });
      ta.dispatchEvent(ev);
    });

    await expect(page.locator('[title="report.pdf"]')).toBeVisible({ timeout: 5000 });
    await expect(page.getByRole("button", { name: "Remove report.pdf" })).toBeVisible();

    await page.getByRole("button", { name: /^send now$/i }).click();
    await expect.poll(() => body).not.toBeNull();
    const payload = body as Record<string, unknown> | null;
    expect(payload?.attachments).toEqual([{ name: "report.pdf", data: expect.any(String) }]);
  });

  test("Queue and Send now enable when attachment is present with empty text", async ({ page }) => {
    const session = makeWorkingSession({ id: "attach-send-1", runtimeAlive: true });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    const queueBtn = page.getByRole("button", { name: /^queue$/i });
    const sendNowBtn = page.getByRole("button", { name: /^send now$/i });
    await expect(queueBtn).toBeDisabled();
    await expect(sendNowBtn).toBeDisabled();

    const dataTransfer = await page.evaluateHandle(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(["PNG"], "attach.png", { type: "image/png" }));
      return dt;
    });
    await page.getByPlaceholder("Message...").dispatchEvent("drop", { dataTransfer });

    await expect(queueBtn).not.toBeDisabled({ timeout: 5000 });
    await expect(sendNowBtn).not.toBeDisabled({ timeout: 5000 });
  });

  test("Queue posts a queued send payload", async ({ page }) => {
    const session = makeWorkingSession({ id: "detail-s3-7", runtimeAlive: true });
    await mockSessionDetail(page, session);
    let body: Record<string, unknown> | null = null;
    await page.route(`**/api/sessions/${session.id}/send`, async (route) => {
      body = (route.request().postDataJSON() as Record<string, unknown>) ?? null;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true }),
      });
    });

    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    await page.getByRole("textbox").fill("Queued follow up");
    await page.getByRole("button", { name: /^queue$/i }).click();

    await expect.poll(() => body).not.toBeNull();
    expect(body).toEqual({ message: "Queued follow up", queue: true });
  });

  test("Queue shows a spinner and blocks duplicate submissions while in flight", async ({
    page,
  }) => {
    test.slow();
    const session = makeWorkingSession({ id: "queue-spinner-1", runtimeAlive: true });
    await mockSessionDetail(page, session);
    let postCount = 0;
    let releaseSend: () => void = () => {};
    const sendPending = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    await page.route(`**/api/sessions/${session.id}/send`, async (route) => {
      postCount += 1;
      await sendPending;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true }),
      });
    });

    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    await page.getByRole("textbox").fill("Queued spinner check");
    const queueIdle = page.getByRole("button", { name: /^queue$/i });
    await queueIdle.click();

    const queueBusy = page.getByRole("button", { name: /^queueing/i });
    const sendBusy = page.getByRole("button", { name: /^sending/i });

    await expect(queueBusy.locator(".voice-spinner")).toBeVisible();
    await expect(queueBusy).toBeDisabled();
    await expect(sendBusy).toBeDisabled();

    await queueBusy.click({ force: true }).catch(() => {});
    await expect.poll(() => postCount, { timeout: 1500 }).toBe(1);

    releaseSend();
    await page.waitForLoadState("networkidle", { timeout: 2000 }).catch(() => {});
  });

  test("composer buttons show inline hotkey hints", async ({ page }) => {
    const session = makeWorkingSession({ id: "detail-s3-hotkeys-1", runtimeAlive: true });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    await expect(page.getByRole("button", { name: /^queue$/i })).not.toContainText("⌘ + ⏎");
    await expect(page.getByRole("button", { name: /^send now$/i })).toContainText("⌘ + ⏎");
  });

  test("Cmd+Enter posts the direct-send payload", async ({ page }) => {
    const session = makeWorkingSession({ id: "detail-s3-hotkeys-2", runtimeAlive: true });
    await mockSessionDetail(page, session);
    let body: Record<string, unknown> | null = null;
    await page.route(`**/api/sessions/${session.id}/send`, async (route) => {
      body = (route.request().postDataJSON() as Record<string, unknown>) ?? null;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true }),
      });
    });

    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    const textarea = page.getByRole("textbox");
    await textarea.fill("Direct with hotkey");
    await textarea.press("Meta+Enter");

    await expect.poll(() => body).not.toBeNull();
    expect(body).toEqual({
      message: "Direct with hotkey",
      queue: false,
      interrupt: true,
    });
  });

  test("plain Enter keeps the newline and does not submit", async ({ page }) => {
    const session = makeWorkingSession({ id: "detail-s3-hotkeys-3", runtimeAlive: true });
    await mockSessionDetail(page, session);
    let sendCalls = 0;
    await page.route(`**/api/sessions/${session.id}/send`, async (route) => {
      sendCalls += 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true }),
      });
    });

    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    const textarea = page.getByRole("textbox");
    await textarea.fill("first line");
    await textarea.press("Enter");
    await textarea.type("second line");

    await expect(textarea).toHaveValue("first line\nsecond line");
    expect(sendCalls).toBe(0);
  });

  test("Send now posts a direct-send payload", async ({ page }) => {
    const session = makeWorkingSession({ id: "detail-s3-8", runtimeAlive: true });
    await mockSessionDetail(page, session);
    let body: Record<string, unknown> | null = null;
    await page.route(`**/api/sessions/${session.id}/send`, async (route) => {
      body = (route.request().postDataJSON() as Record<string, unknown>) ?? null;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true }),
      });
    });

    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    await page.getByRole("textbox").fill("Send immediately");
    await page.getByRole("button", { name: /^send now$/i }).click();

    await expect.poll(() => body).not.toBeNull();
    expect(body).toEqual({
      message: "Send immediately",
      queue: false,
      interrupt: true,
    });
  });

  test("history restores a saved message with its timestamp", async ({ page }) => {
    await page.setViewportSize({ width: 744, height: 800 });
    await page.addInitScript(() => {
      window.localStorage.setItem(
        "spur:input-history:session-message",
        JSON.stringify([
          {
            value: "Saved follow up",
            savedAt: "2026-04-17T08:15:00.000Z",
          },
          { value: "Earlier follow up", savedAt: "2026-04-17T07:15:00.000Z" },
          { value: "Saved review note", savedAt: "2026-04-17T06:15:00.000Z" },
          { value: "Saved test notes", savedAt: "2026-04-17T05:15:00.000Z" },
          { value: "First saved prompt", savedAt: "2026-04-17T04:15:00.000Z" },
        ]),
      );
    });
    const session = makeWorkingSession({ id: "detail-s3-history-1", state: "waiting" });
    await mockSessionDetail(page, session);
    await mockSessionConversation(page, session.id, "waiting");
    let sendCalls = 0;
    await page.route(`**/api/sessions/${session.id}/send`, (route) => {
      sendCalls += 1;
      return route.fulfill({ json: { ok: true } });
    });
    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    const chat = page.getByRole("tabpanel", { name: "Chat", exact: true });
    const draft = chat.getByRole("textbox");
    await expect(draft).toHaveValue("");
    await expect(chat.getByTestId("conversation-scroll")).toHaveCount(0);
    await chat.getByRole("button", { name: "History", exact: true }).click();
    const history = chat.getByRole("dialog", { name: "Input history", exact: true });
    const newest = history.getByRole("button", { name: /saved follow up/i });
    await expect(newest.getByText("2026-04-17 08:15 UTC")).toBeVisible();
    await expect
      .poll(() =>
        newest.evaluate((entry) => {
          const { x, y, width, height } = entry.getBoundingClientRect();
          return entry.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        }),
      )
      .toBe(true);
    await newest.click();
    await expect(draft).toHaveValue("Saved follow up");
    await expect(history).toHaveCount(0);
    expect(sendCalls).toBe(0);
  });

  test("failed voice transcription keeps playback and retry controls", async ({ page }) => {
    await installVoiceMediaMocks(page);
    const session = makeWorkingSession({ id: "detail-s3-retained-voice", runtimeAlive: true });
    let transcribeCalls = 0;
    await mockSessionDetail(page, session);
    await mockVoiceStatus(page);
    await page.route("**/api/runtime/voice/transcribe", async (route) => {
      transcribeCalls += 1;
      if (transcribeCalls <= 3) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "Voice API unavailable" }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ text: "Recovered retained recording" }),
      });
    });

    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);
    await page.getByRole("button", { name: /start voice recording/i }).click();
    await expect(page.getByRole("button", { name: /stop voice recording/i })).toBeVisible();
    await expect(page.getByRole("button", { name: /cancel voice recording/i })).toBeVisible();
    await page.getByRole("button", { name: /stop voice recording/i }).click();

    await expect(page.getByText(/Failed to transcribe audio after 3 attempts/i)).toBeVisible();
    await expect(page.getByRole("button", { name: /play failed voice recording/i })).toBeVisible();
    await expect(page.getByRole("button", { name: /retry failed voice recording/i })).toBeVisible();
    await expect(
      page.getByRole("button", { name: /discard failed voice recording/i }),
    ).toBeVisible();

    await page.getByRole("button", { name: /retry failed voice recording/i }).click();

    await expect(page.getByRole("textbox")).toHaveValue("Recovered retained recording");
    await expect(page.getByRole("button", { name: /start voice recording/i })).toBeVisible();
    await expect(page.getByRole("button", { name: /retry failed voice recording/i })).toHaveCount(
      0,
    );
  });
});

test.describe("S3 mobile voice", () => {
  test("mobile voice input does not surface a spurious no-audio error in standalone-style flows", async ({
    browser,
  }) => {
    const context = await browser.newContext({ ...devices["iPhone 13"] });
    await installApiRouteGuardsOnContext(context);
    const page = await context.newPage();
    const session = makeWorkingSession({ id: "detail-s3-mobile-voice-1", runtimeAlive: true });
    let transcribeCalls = 0;

    try {
      await page.addInitScript(() => {
        class MobilePwaMediaRecorder {
          mimeType = "audio/webm";
          state = "inactive";
          private listeners = new Map<string, Array<(event?: unknown) => void>>();
          private requestedFlush = false;

          addEventListener(type: string, listener: (event?: unknown) => void) {
            this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
          }

          start() {
            this.state = "recording";
          }

          requestData() {
            this.requestedFlush = true;
          }

          stop() {
            this.state = "inactive";
            const blob = new Blob(["voice-audio"], { type: this.mimeType });
            if (this.requestedFlush) {
              this.emit("stop");
              queueMicrotask(() => {
                this.emit("dataavailable", blob);
              });
              return;
            }
            this.emit("dataavailable", blob);
            this.emit("stop");
          }

          private emit(type: string, data?: Blob) {
            for (const listener of this.listeners.get(type) ?? []) {
              listener(data ? { data } : undefined);
            }
          }
        }

        Object.defineProperty(window, "MediaRecorder", {
          configurable: true,
          writable: true,
          value: MobilePwaMediaRecorder,
        });
        Object.defineProperty(navigator, "mediaDevices", {
          configurable: true,
          value: {
            getUserMedia: async () => ({
              getTracks: () => [{ stop() {} }],
            }),
          },
        });
      });

      await mockSessionDetail(page, session);
      await mockSessionConversation(page, session.id, "waiting");
      await mockVoiceStatus(page);
      await mockVoiceTranscribe(page, "Mobile PWA voice still works", () => {
        transcribeCalls += 1;
      });

      await page.goto(`/sessions/${session.id}`);
      const chat = await openPhonePane(page, "Chat");
      await chat.getByRole("button", { name: /start voice recording/i }).click();
      await expect(chat.getByRole("button", { name: /stop voice recording/i })).toBeVisible();
      await chat.getByRole("button", { name: /stop voice recording/i }).click();

      await expect(chat.getByRole("textbox", { name: "Message", exact: true })).toHaveValue(
        "Mobile PWA voice still works",
      );
      await expect(
        page.getByText(
          "Voice recording captured no audio. Check your microphone input and try again.",
        ),
      ).toHaveCount(0);
      expect(transcribeCalls).toBe(1);
    } finally {
      await context.close();
    }
  });
});

// S3b: Queued messages section
test.describe("S3b: Queued messages section", () => {
  test("shows the full queued stack in FIFO order", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-s3b-1",
      queuedMessages: {
        messages: [
          "Manual queued follow-up",
          "[Spur step 2/3: implement]\nDo only this step for the task below. When it is done, stop and wait for the next Spur message.\n\nTask:\nImplement the feature",
          "[Spur step 3/3: test]\nThis is the final step for the task below.\n\nTask:\nImplement the feature",
        ],
        awaitingPrompt: false,
      },
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    await expect(page.getByRole("heading", { name: /queued messages/i })).toBeVisible();
    const items = page.getByRole("list", { name: /queued messages list/i }).getByRole("listitem");
    await expect(items).toHaveCount(3);
    await expect(items.nth(0)).toContainText("Manual queued follow-up");
    await expect(items.nth(1)).toContainText("[Spur step 2/3: implement]");
    await expect(items.nth(2)).toContainText("[Spur step 3/3: test]");
  });

  test("shows awaiting prompt hint when queue is blocked", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-s3b-2",
      queuedMessages: {
        messages: ["Queued follow-up"],
        awaitingPrompt: true,
      },
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    await expect(page.getByRole("heading", { name: /queued messages/i })).toBeVisible();
    await expect(page.getByText(/queued messages will send automatically/i)).toBeVisible();
    await expect(
      page.getByRole("list", { name: /queued messages list/i }).getByRole("listitem"),
    ).toHaveCount(1);
  });

  test("removes a real queued row, leaves the auto-step row uncontrolled, and never targets it by index", async ({
    page,
  }) => {
    let session = makeWorkingSession({
      id: "detail-s3b-3",
      queuedMessages: {
        messages: ["first follow-up", "second follow-up"],
        awaitingPrompt: false,
        pipelineMessages: ["Ship the feature — step 2/3: implement"],
      },
    });
    await page.route(`**/api/sessions/${session.id}`, (route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(session),
      });
    });
    await mockSessionConversation(page, session.id, "waiting");
    await mockVoiceStatus(page);
    let removeRequestBody: unknown = null;
    await page.route(`**/api/sessions/${session.id}/queue/remove`, async (route) => {
      removeRequestBody = route.request().postDataJSON();
      const { message } = removeRequestBody as { message: string };
      const queuedMessages = session.queuedMessages ?? { messages: [], awaitingPrompt: false };
      session = {
        ...session,
        queuedMessages: {
          ...queuedMessages,
          messages: queuedMessages.messages.filter((m) => m !== message),
        },
      };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(session),
      });
    });

    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    await expect(page.getByText("first follow-up")).toBeVisible();
    await expect(page.getByText("second follow-up")).toBeVisible();
    await expect(page.getByText("Ship the feature — step 2/3: implement")).toBeVisible();

    // Both controls render on real rows only — the auto (pipeline-derived)
    // row has neither.
    await expect(page.getByLabel(/^Remove queued message #\d+$/)).toHaveCount(2);
    await expect(page.getByLabel(/^Send queued message #\d+ now$/)).toHaveCount(2);

    await page.getByLabel("Remove queued message #1").click();

    await expect.poll(() => removeRequestBody).toEqual({ message: "first follow-up" });
    await expect(page.getByText("first follow-up")).toHaveCount(0);
    await expect(page.getByText("second follow-up")).toBeVisible();
    // The auto row is unaffected and still carries no controls after the
    // refetch.
    await expect(page.getByText("Ship the feature — step 2/3: implement")).toBeVisible();
    await expect(page.getByLabel(/^Remove queued message #\d+$/)).toHaveCount(1);
  });

  test("flushing a row that hits a 409 (delivery in flight) surfaces the daemon's message as a toast and keeps the row", async ({
    page,
  }) => {
    const session = makeWorkingSession({
      id: "detail-s3b-4",
      queuedMessages: {
        messages: ["queued now"],
        awaitingPrompt: false,
      },
    });
    await mockSessionDetail(page, session);
    await mockSessionConversation(page, session.id, "waiting");
    await mockVoiceStatus(page);
    await page.route(`**/api/sessions/${session.id}/queue/flush`, async (route) => {
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: "Delivery already in flight for detail-s3b-4" }),
      });
    });

    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    await page.getByLabel("Send queued message #1 now").click();

    await expect(page.getByText("Delivery already in flight for detail-s3b-4")).toBeVisible();
    await expect(page.getByText("queued now")).toBeVisible();
  });
});

// S4: Links section
test.describe("S4: Links section", () => {
  test("links section visible when session has links", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-s4-1",
      slots: {
        title: "Session with links",
        links: [{ label: "docs", url: "https://example.com/docs" }],
      },
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    // Links section header
    await expect(page.getByText("Links").first()).toBeVisible();
    const link = page.getByRole("link", { name: "docs" });
    await expect(link).toBeVisible();
  });

  test("canonical github-pr links stay surfaced as header badges", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-s4-pr",
      slots: {
        title: "Session with GitHub PR",
        links: [{ label: "github-pr", url: "https://github.com/test/repo/pull/42" }],
      },
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    await expect(page.locator('a[href="https://github.com/test/repo/pull/42"]')).toHaveCount(1);
    await expect(page.getByRole("link", { name: "#42" })).toBeVisible();
    await expect(page.getByRole("link", { name: "github pr" })).toHaveCount(0);
  });

  test("surfaced badge URLs are not repeated in the Links section", async ({ page }) => {
    const githubUrl = "https://github.com/test/repo/pull/42";
    const gitlabUrl = "https://gitlab.com/test/repo/-/merge_requests/7";
    const trackerUrl = "https://jira.example.com/browse/WEBDEV-4617";
    const docsUrl = "https://example.com/docs";
    const session = makeWorkingSession({
      id: "detail-s4-dedupe",
      slots: {
        title: "Session with surfaced links",
        links: [
          { label: "github-pr", url: githubUrl },
          { label: "docs", url: githubUrl },
          { label: "gitlab-pr", url: gitlabUrl },
          { label: "docs", url: gitlabUrl },
          { label: "tracker", url: trackerUrl },
          { label: "docs", url: trackerUrl },
          { label: "docs", url: docsUrl },
        ],
      },
    });
    await mockSessionDetail(page, session);
    await mockPrStatusFor(page, () => ({
      state: "open",
      reviewDecision: "approved",
      ciStatus: "success",
      totalThreads: 0,
      unresolvedThreads: 0,
      canMerge: false,
    }));
    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    await expect(page.locator(`a[href="${docsUrl}"]`)).toHaveCount(1);
    await expect(page.locator(`a[href="${githubUrl}"]`)).toHaveCount(1);
    await expect(page.locator(`a[href="${gitlabUrl}"]`)).toHaveCount(1);
    await expect(page.locator(`a[href="${trackerUrl}"]`)).toHaveCount(1);
    await expect(page.getByRole("link", { name: "docs" })).toBeVisible();
    await expect(page.getByRole("link", { name: "github pr" })).toHaveCount(0);
    const links = page.getByRole("heading", { name: "Links", exact: true }).locator("..");
    await expect(links.locator(`a[href="${gitlabUrl}"]`)).toBeVisible();
  });

  test("links open in new tab", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-s4-2",
      slots: {
        title: "Session with external link",
        links: [{ label: "docs", url: "https://example.com/docs" }],
      },
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    const link = page.getByRole("link", { name: "docs" });
    await expect(link).toHaveAttribute("target", "_blank");
  });

  test("PR links show compact approval indicator from reviewDecision", async ({ page }) => {
    const prUrl = "https://github.com/test/repo/pull/42002";
    const session = makeWorkingSession({
      id: "detail-s4-pr-1",
      slots: {
        title: "Session with PR",
        links: [{ label: "pr", url: prUrl }],
      },
    });
    await mockPrStatusFor(page, () => ({
      state: "open",
      reviewDecision: "approved",
      ciStatus: "success",
      totalThreads: 2,
      unresolvedThreads: 0,
    }));
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    const prLink = page.locator(`a[href='${prUrl}']`).first();
    await expect(prLink).toBeVisible();
    await expect(prLink.locator("[data-pr-review-decision='approved']")).toBeVisible();
  });
});

test.describe("S4b: Artifacts section", () => {
  async function previewPhoneArtifact(page: Page, name: string) {
    const pane = await openPhonePane(page, "Artifacts");
    await pane.getByRole("button", { name: `Preview ${name}`, exact: true }).click({ force: true });
  }

  test("renders artifact cards with preview and download actions", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-s4b-1",
      artifacts: [
        {
          id: "screenshot.png",
          name: "screenshot.png",
          size: 1024,
          mimeType: "image/png",
          kind: "image",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
        {
          id: "capture.webm",
          name: "capture.webm",
          size: 2048,
          mimeType: "video/webm",
          kind: "video",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
        {
          id: "trace.log",
          name: "trace.log",
          size: 4096,
          mimeType: "text/plain; charset=utf-8",
          kind: "download",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
      ],
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    await showArtifacts(page);
    await expect(page.getByAltText("screenshot.png")).toBeVisible();
    await expect(page.getByLabel("capture.webm preview")).toBeVisible();
    await expect(page.getByText("trace.log")).toBeVisible();

    await page.getByText("screenshot.png").hover();
    await page.getByRole("button", { name: "Preview screenshot.png" }).click();
    const dialog = page.getByRole("dialog", { name: "Artifact preview screenshot.png" });
    await expect(dialog).toBeVisible();
    await expectArtifactControlsOutsideSurface(page);
    await expect(dialog.getByText(/^\d+ \/ \d+$/)).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Previous artifact" })).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "Next artifact" })).toBeEnabled();
    await expect(dialog.getByRole("link", { name: "Download screenshot.png" })).toHaveAttribute(
      "href",
      "/api/sessions/detail-s4b-1/artifacts/screenshot.png",
    );

    const imageSurfaceBox = await dialog.getByLabel("Artifact preview surface").boundingBox();
    expect(imageSurfaceBox).not.toBeNull();
    if (!imageSurfaceBox) throw new Error("Artifact preview surface missing bounds");
    await page.mouse.click(
      imageSurfaceBox.x + imageSurfaceBox.width * 0.75,
      imageSurfaceBox.y + imageSurfaceBox.height / 2,
    );
    await expect(page.getByRole("dialog", { name: "Artifact preview capture.webm" })).toBeVisible();
    await expectArtifactControlsOutsideSurface(page);

    const videoDialog = page.getByRole("dialog", { name: "Artifact preview capture.webm" });
    const videoSurfaceBox = await videoDialog.getByLabel("Artifact preview surface").boundingBox();
    expect(videoSurfaceBox).not.toBeNull();
    if (!videoSurfaceBox) throw new Error("Artifact preview surface missing bounds");
    await page.mouse.move(
      videoSurfaceBox.x + videoSurfaceBox.width * 0.75,
      videoSurfaceBox.y + videoSurfaceBox.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      videoSurfaceBox.x + videoSurfaceBox.width * 0.25,
      videoSurfaceBox.y + videoSurfaceBox.height / 2 + 4,
    );
    await page.mouse.up();
    const fileDialog = page.getByRole("dialog", { name: "Artifact preview trace.log" });
    await expect(fileDialog).toBeVisible();
    await expectArtifactControlsOutsideSurface(page);
    await expect(fileDialog.getByRole("button", { name: "Next artifact" })).toBeDisabled();
    await expect(fileDialog.getByRole("link", { name: "Download File" })).toHaveAttribute(
      "href",
      "/api/sessions/detail-s4b-1/artifacts/trace.log",
    );
    await fileDialog.getByRole("link", { name: "Download File" }).click({ trial: true });
    await expect(fileDialog).toBeVisible();

    await fileDialog.getByRole("button", { name: "Previous artifact" }).click();
    await expect(page.getByRole("dialog", { name: "Artifact preview capture.webm" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("renders a nested artifact under its relative path and opens it through the same URL", async ({
    page,
  }) => {
    const session = makeWorkingSession({
      id: "detail-s4b-nested",
      artifacts: [
        {
          id: "design/design-spec.md",
          name: "design/design-spec.md",
          size: 512,
          mimeType: "text/markdown; charset=utf-8",
          kind: "text",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
      ],
    });
    await mockSessionDetail(page, session);
    await page.route(
      "**/api/sessions/detail-s4b-nested/artifacts/design/design-spec.md",
      (route) => {
        route.fulfill({ status: 200, contentType: "text/markdown", body: "# spec" });
      },
    );
    await page.goto(`/sessions/${session.id}`);

    await showArtifacts(page);
    // The card renders the full relative path, not just the basename.
    await expect(page.getByText("design/design-spec.md")).toBeVisible();
    const downloadLink = page.getByRole("link", { name: "Download design/design-spec.md" });
    await expect(downloadLink).toHaveAttribute(
      "href",
      "/api/sessions/detail-s4b-nested/artifacts/design/design-spec.md",
    );
    await expect(downloadLink).toHaveAttribute("download", "design-spec.md");
  });

  test("artifact list view does not scroll the page horizontally on a narrow viewport", async ({
    page,
  }) => {
    // Reproduces the reviewer's PR #789 measurement (scrollWidth 402 vs
    // innerWidth 390 at 390px) with the current HEAD's Updated column always
    // visible, which grows the row further. Name must shrink and any
    // remaining overflow must stay inside the table, never the page.
    const session = makeWorkingSession({
      id: "detail-s4b-narrow-list",
      artifacts: [
        {
          id: "report.html",
          name: "a-fairly-long-generated-report-name-for-this-session.html",
          size: 123_456,
          mimeType: "text/html",
          kind: "download",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
      ],
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    const pane = await openPhonePane(page, "Artifacts");
    await pane
      .getByRole("tablist", { name: "Artifact view" })
      .getByRole("button", { name: "List" })
      .click();
    await expect(pane.getByRole("columnheader", { name: /Updated/ })).toBeVisible();

    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    const innerWidth = await page.evaluate(() => window.innerWidth);
    expect(scrollWidth).toBeLessThanOrEqual(innerWidth);
  });

  test("filters artifacts by format", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-s4b-format",
      artifacts: [
        {
          id: "shot.png",
          name: "shot.png",
          size: 1024,
          mimeType: "image/png",
          kind: "image",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
        {
          id: "notes.txt",
          name: "notes.txt",
          size: 1024,
          mimeType: "text/plain; charset=utf-8",
          kind: "download",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
      ],
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    const format = page.getByRole("tablist", { name: "Artifact format" });
    await showArtifacts(page);
    await format.getByRole("button", { name: "PNG (1)" }).click();

    await expect(page.getByText("notes.txt")).toBeHidden();
    await expect(page.getByText("shot.png")).toBeVisible();
    await expect(format.getByRole("button", { name: "PNG (1)" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  test("format control wraps without horizontal scroll on a narrow viewport", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-s4b-format-narrow",
      artifacts: [
        {
          id: "shot.png",
          name: "shot.png",
          size: 1024,
          mimeType: "image/png",
          kind: "image",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
        {
          id: "notes.txt",
          name: "notes.txt",
          size: 1024,
          mimeType: "text/plain; charset=utf-8",
          kind: "download",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
        {
          id: "run.webm",
          name: "run.webm",
          size: 1024,
          mimeType: "video/webm",
          kind: "video",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
        {
          id: "upload.txt",
          name: "upload.txt",
          size: 1024,
          mimeType: "text/plain; charset=utf-8",
          kind: "download",
          origin: "intentional",
          addedByUser: true,
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
        {
          id: "notes.md",
          name: "notes.md",
          size: 1024,
          mimeType: "text/markdown",
          kind: "text",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
        {
          id: "page.html",
          name: "page.html",
          size: 1024,
          mimeType: "text/html",
          kind: "download",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
        {
          id: "data.json",
          name: "data.json",
          size: 1024,
          mimeType: "application/json",
          kind: "download",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
      ],
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    const pane = await openPhonePane(page, "Artifacts");
    await expect(pane.getByRole("tablist", { name: "Artifact category" })).toBeVisible();
    await expect(pane.getByRole("tablist", { name: "Artifact format" })).toBeVisible();

    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    const innerWidth = await page.evaluate(() => window.innerWidth);
    expect(scrollWidth).toBeLessThanOrEqual(innerWidth);
  });

  test("renders artifact names with a leading neutral character in original visual order", async ({
    page,
  }) => {
    // A leading `.`, `_`, `(`, or digit run is a weak/neutral character under the Unicode
    // Bidi Algorithm: under `dir="rtl"` it takes the paragraph's RTL base direction and
    // reorders to the opposite end (".env.example" paints as "env.example."). The name
    // must render in original character order regardless.
    const names = [
      ".env.example",
      ".claude/settings.json",
      "2026-04-02-report.md",
      "01-intro.md",
      "(draft) plan.md",
      "_under.md",
      "100%.txt",
    ];
    const session = makeWorkingSession({
      id: "detail-s4b-bidi",
      artifacts: names.map((name, index) => ({
        id: name,
        name,
        size: 100 + index,
        mimeType: "text/plain",
        kind: "text" as const,
        origin: "intentional" as const,
        createdAt: "2026-04-02T10:00:00.000Z",
        updatedAt: `2026-04-02T10:0${index}:00.000Z`,
      })),
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);
    await showArtifacts(page);

    for (const name of names) {
      await assertVisualCharOrder(page.locator(`[title="${name}"]`).first(), name);
    }
  });

  test("shows the truncation banner when artifactsTruncated is set", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-s4b-truncated",
      artifacts: [
        {
          id: "shot.png",
          name: "shot.png",
          size: 1024,
          mimeType: "image/png",
          kind: "image",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
      ],
      artifactsTruncated: true,
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    await showArtifacts(page);
    await expect(page.getByRole("heading", { name: /^Artifacts/ })).toBeVisible();
    await expect(page.getByText(/nested artifacts were truncated/i)).toBeVisible();
    // The banner never names a specific count: truncation can fire on the entry budget
    // with zero nested rows emitted, so a stated count would be false in that case.
    await expect(page.getByText(/\d+\s*files/i)).toHaveCount(0);
  });

  test("image lightbox zoom buttons scale and reset the preview", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-s4b-zoom",
      artifacts: [
        {
          id: "shot.png",
          name: "shot.png",
          size: 1024,
          mimeType: "image/png",
          kind: "image",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
      ],
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    await showArtifacts(page);
    await page.getByRole("button", { name: "Preview shot.png" }).click({ force: true });
    const dialog = page.getByRole("dialog", { name: "Artifact preview shot.png" });
    await expect(dialog).toBeVisible();

    const image = dialog.locator("img");
    const zoomIn = dialog.getByRole("button", { name: "Zoom in" });
    const zoomOut = dialog.getByRole("button", { name: "Zoom out" });
    const resetZoom = dialog.getByRole("button", { name: "Reset zoom" });

    await expect(zoomOut).toBeDisabled();
    await expect(resetZoom).toBeDisabled();
    await expect(image).toHaveAttribute("style", /scale\(1\)/);

    await zoomIn.click();
    await expect(image).toHaveAttribute("style", /scale\(1\.5\)/);
    await expect(zoomOut).toBeEnabled();
    await expect(resetZoom).toBeEnabled();

    await resetZoom.click();
    await expect(image).toHaveAttribute("style", /scale\(1\)/);
    await expect(zoomOut).toBeDisabled();
    await expect(resetZoom).toBeDisabled();
  });

  test("text lightbox preview scrolls overflowing content", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-s4b-text-scroll",
      artifacts: [
        {
          id: "long.txt",
          name: "long.txt",
          size: 4096,
          mimeType: "text/plain; charset=utf-8",
          kind: "text",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
      ],
    });
    await mockSessionDetail(page, session);
    await page.route("**/api/sessions/detail-s4b-text-scroll/artifacts/long.txt", (route) => {
      void route.fulfill({
        status: 200,
        contentType: "text/plain; charset=utf-8",
        body: Array.from({ length: 400 }, (_, index) => `line ${index + 1}`).join("\n"),
      });
    });
    await page.goto(`/sessions/${session.id}`);

    await showArtifacts(page);
    await page.getByRole("button", { name: "Preview long.txt" }).click({ force: true });
    const dialog = page.getByRole("dialog", { name: "Artifact preview long.txt" });
    await expect(dialog).toBeVisible();

    const scroller = dialog.locator("[data-artifact-lightbox-interactive]");
    await expect(scroller).toBeVisible();
    const overflow = await scroller.evaluate((node) => node.scrollHeight > node.clientHeight);
    expect(overflow).toBe(true);
    await scroller.evaluate((node) => {
      node.scrollTop = 200;
    });
    const scrolled = await scroller.evaluate((node) => node.scrollTop);
    expect(scrolled).toBeGreaterThan(0);
    await expect(scroller).toHaveCSS("overscroll-behavior-y", "contain");
  });

  test("tap on an oversize text preview still navigates to the next artifact", async ({ page }) => {
    // Oversize artifacts never get fetched (SessionDetail.tsx TEXT_ARTIFACT_MAX_BYTES guard),
    // so this reaches a deterministic non-content state without stalling any route.
    const session = makeWorkingSession({
      id: "detail-s4b-oversize-nav",
      artifacts: [
        {
          id: "huge-one.txt",
          name: "huge-one.txt",
          size: 1024 * 1024 + 1,
          mimeType: "text/plain; charset=utf-8",
          kind: "text",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
        {
          id: "huge-two.txt",
          name: "huge-two.txt",
          size: 1024 * 1024 + 1,
          mimeType: "text/plain; charset=utf-8",
          kind: "text",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
      ],
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    await showArtifacts(page);
    await page.getByRole("button", { name: "Preview huge-one.txt" }).click({ force: true });
    const dialog = page.getByRole("dialog", { name: "Artifact preview huge-one.txt" });
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText("File exceeds 1 MiB preview limit. Download to view the full content."),
    ).toBeVisible();

    const surfaceBox = await dialog.getByLabel("Artifact preview surface").boundingBox();
    expect(surfaceBox).not.toBeNull();
    if (!surfaceBox) throw new Error("Artifact preview surface missing bounds");
    await page.mouse.click(
      surfaceBox.x + surfaceBox.width * 0.75,
      surfaceBox.y + surfaceBox.height / 2,
    );

    await expect(page.getByRole("dialog", { name: "Artifact preview huge-two.txt" })).toBeVisible();
  });

  test("mobile text lightbox scrolls on first open without a pinch", async ({ browser }) => {
    const context = await browser.newContext({ ...devices["iPhone 13"] });
    await installApiRouteGuardsOnContext(context);
    const page = await context.newPage();
    const session = makeWorkingSession({
      id: "detail-s4b-mobile-text-scroll",
      artifacts: [
        {
          id: "long.txt",
          name: "long.txt",
          size: 4096,
          mimeType: "text/plain; charset=utf-8",
          kind: "text",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
      ],
    });

    try {
      await mockSessionDetail(page, session);
      await page.route(
        "**/api/sessions/detail-s4b-mobile-text-scroll/artifacts/long.txt",
        (route) => {
          void route.fulfill({
            status: 200,
            contentType: "text/plain; charset=utf-8",
            body: Array.from({ length: 400 }, (_, index) => `line ${index + 1}`).join("\n"),
          });
        },
      );
      await page.goto(`/sessions/${session.id}`);
      await previewPhoneArtifact(page, "long.txt");

      const dialog = page.getByRole("dialog", { name: "Artifact preview long.txt" });
      await expect(dialog).toBeVisible();

      const scroller = dialog.locator("[data-artifact-lightbox-interactive]");
      await expect(scroller).toHaveCSS("overflow-y", "auto");

      const overflow = await scroller.evaluate((node) => node.scrollHeight > node.clientHeight);
      expect(overflow).toBe(true);

      const box = await scroller.boundingBox();
      expect(box).not.toBeNull();
      if (!box) throw new Error("Artifact preview scroller missing bounds");
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, 240);

      await expect.poll(() => scroller.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);

      const bodyOverflow = await page.evaluate(() => document.body.style.overflow);
      expect(bodyOverflow).toBe("hidden");

      await expectArtifactControlsOutsideSurface(page);
    } finally {
      await context.close();
    }
  });

  test("mobile pinch zooms the image lightbox preview", async ({ browser }) => {
    const context = await browser.newContext({ ...devices["iPhone 13"] });
    await installApiRouteGuardsOnContext(context);
    const page = await context.newPage();
    const session = makeWorkingSession({
      id: "detail-s4b-pinch",
      artifacts: [
        {
          id: "pinch.png",
          name: "pinch.png",
          size: 1024,
          mimeType: "image/png",
          kind: "image",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
      ],
    });

    try {
      await mockSessionDetail(page, session);
      await page.route(`**/api/sessions/${session.id}/artifacts/pinch.png`, (route) => {
        void route.fulfill({
          status: 200,
          contentType: "image/png",
          body: Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
            "base64",
          ),
        });
      });
      await page.goto(`/sessions/${session.id}`);
      await previewPhoneArtifact(page, "pinch.png");

      const dialog = page.getByRole("dialog", { name: "Artifact preview pinch.png" });
      await expect(dialog).toBeVisible();
      const pinchSurface = dialog.locator('[class*="touch-action:none"]').first();
      await expect(pinchSurface).toBeVisible();

      const image = dialog.locator("img");
      await expect(image).toHaveClass(/opacity-100/);

      await dispatchPointerPinch(pinchSurface, 40, 80);

      await expect(image).toHaveAttribute("style", /scale\((?:1\.\d|[2-5])/);
    } finally {
      await context.close();
    }
  });

  test("mobile touch swipe navigates the artifact lightbox without taking vertical scroll", async ({
    browser,
  }) => {
    const context = await browser.newContext({ ...devices["iPhone 13"] });
    await installApiRouteGuardsOnContext(context);
    const page = await context.newPage();
    const session = makeWorkingSession({
      id: "detail-s4b-touch-swipe",
      artifacts: [
        {
          id: "first.png",
          name: "first.png",
          size: 1024,
          mimeType: "image/png",
          kind: "image",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
        {
          id: "second.png",
          name: "second.png",
          size: 1024,
          mimeType: "image/png",
          kind: "image",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
      ],
    });

    try {
      await mockSessionDetail(page, session);
      await page.goto(`/sessions/${session.id}`);
      await previewPhoneArtifact(page, "first.png");

      const firstDialog = page.getByRole("dialog", { name: "Artifact preview first.png" });
      await expect(firstDialog).toBeVisible();
      await expect(firstDialog.getByRole("button", { name: "Previous artifact" })).toHaveCount(1);
      await expect(firstDialog.getByRole("button", { name: "Next artifact" })).toHaveCount(1);
      const firstSurface = firstDialog.getByLabel("Artifact preview surface");
      await expect(firstSurface).toHaveCSS("touch-action", "pan-y");
      const firstSurfaceBox = await firstSurface.boundingBox();
      expect(firstSurfaceBox).not.toBeNull();
      if (!firstSurfaceBox) throw new Error("Artifact preview surface missing bounds");

      await dispatchTouchSwipe(
        page,
        {
          x: firstSurfaceBox.x + firstSurfaceBox.width * 0.75,
          y: firstSurfaceBox.y + firstSurfaceBox.height / 2,
        },
        {
          x: firstSurfaceBox.x + firstSurfaceBox.width * 0.25,
          y: firstSurfaceBox.y + firstSurfaceBox.height / 2 + 4,
        },
      );

      const secondDialog = page.getByRole("dialog", { name: "Artifact preview second.png" });
      await expect(secondDialog).toBeVisible();
      const secondSurfaceBox = await secondDialog
        .getByLabel("Artifact preview surface")
        .boundingBox();
      expect(secondSurfaceBox).not.toBeNull();
      if (!secondSurfaceBox) throw new Error("Artifact preview surface missing bounds");

      await dispatchTouchSwipe(
        page,
        {
          x: secondSurfaceBox.x + secondSurfaceBox.width / 2,
          y: secondSurfaceBox.y + secondSurfaceBox.height * 0.25,
        },
        {
          x: secondSurfaceBox.x + secondSurfaceBox.width / 2 + 8,
          y: secondSurfaceBox.y + secondSurfaceBox.height * 0.75,
        },
      );
      await expect(secondDialog).toBeVisible();

      await dispatchTouchSwipe(
        page,
        {
          x: secondSurfaceBox.x + secondSurfaceBox.width * 0.25,
          y: secondSurfaceBox.y + secondSurfaceBox.height / 2,
        },
        {
          x: secondSurfaceBox.x + secondSurfaceBox.width * 0.75,
          y: secondSurfaceBox.y + secondSurfaceBox.height / 2 + 4,
        },
      );
      await expect(page.getByRole("dialog", { name: "Artifact preview first.png" })).toBeVisible();
    } finally {
      await context.close();
    }
  });

  test("mobile text artifact preview keeps side controls outside wrapped content", async ({
    browser,
  }) => {
    const context = await browser.newContext({ ...devices["iPhone 13"] });
    await installApiRouteGuardsOnContext(context);
    const page = await context.newPage();
    const session = makeWorkingSession({
      id: "detail-s4b-mobile-text-controls",
      artifacts: [
        {
          id: "wrapped.txt",
          name: "wrapped.txt",
          size: 180,
          mimeType: "text/plain; charset=utf-8",
          kind: "text",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
        {
          id: "next.txt",
          name: "next.txt",
          size: 24,
          mimeType: "text/plain; charset=utf-8",
          kind: "text",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
      ],
    });

    try {
      await mockSessionDetail(page, session);
      await page.route(
        "**/api/sessions/detail-s4b-mobile-text-controls/artifacts/wrapped.txt",
        (route) => {
          void route.fulfill({
            status: 200,
            contentType: "text/plain; charset=utf-8",
            body: "wrapped text preview starts with a deliberately long line that must wrap without sitting under the next control",
          });
        },
      );
      await page.route(
        "**/api/sessions/detail-s4b-mobile-text-controls/artifacts/next.txt",
        (route) => {
          void route.fulfill({
            status: 200,
            contentType: "text/plain; charset=utf-8",
            body: "next file",
          });
        },
      );

      await page.goto(`/sessions/${session.id}`);
      await previewPhoneArtifact(page, "wrapped.txt");

      const dialog = page.getByRole("dialog", { name: "Artifact preview wrapped.txt" });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByText(/wrapped text preview starts/)).toBeVisible();
      await expectArtifactControlsOutsideSurface(page);
      await expect(dialog.getByRole("button", { name: "Next artifact" })).toBeEnabled();

      const viewportWidth = page.viewportSize()?.width ?? 0;
      const surfaceBox = await dialog.getByLabel("Artifact preview surface").boundingBox();
      const nextBox = await dialog.getByRole("button", { name: "Next artifact" }).boundingBox();
      expect(surfaceBox).not.toBeNull();
      expect(nextBox).not.toBeNull();
      if (!surfaceBox || !nextBox) throw new Error("Artifact lightbox layout missing bounds");
      expect(surfaceBox.width).toBeCloseTo(viewportWidth, 0);
      expect(nextBox.y + nextBox.height).toBeLessThanOrEqual(surfaceBox.y + 0.5);
      await expect(dialog.getByText(/ · text · /)).not.toBeVisible();
      await expect(dialog.getByRole("heading", { name: "wrapped.txt" }).locator("../..")).toHaveCSS(
        "padding-top",
        "6px",
      );
    } finally {
      await context.close();
    }
  });

  test("mobile image lightbox is edge to edge with tap thirds and an immersive header", async ({
    browser,
  }) => {
    // The preset viewport is 664 tall; the design measures a full 844 tall phone screen.
    const context = await browser.newContext({
      ...devices["iPhone 13"],
      viewport: { width: 390, height: 844 },
    });
    await installApiRouteGuardsOnContext(context);
    const page = await context.newPage();
    const session = makeWorkingSession({
      id: "detail-s4b-mobile-image",
      artifacts: ["portrait.svg", "landscape.svg"].map((name) => ({
        id: name,
        name,
        size: 512,
        mimeType: "image/svg+xml",
        kind: "image" as const,
        origin: "intentional" as const,
        createdAt: "2026-04-02T10:00:00.000Z",
        updatedAt: "2026-04-02T10:00:00.000Z",
      })),
    });
    const svgSizes: Record<string, [number, number]> = {
      "portrait.svg": [1080, 1920],
      "landscape.svg": [1920, 1080],
    };

    try {
      await mockSessionDetail(page, session);
      for (const [name, [width, height]] of Object.entries(svgSizes)) {
        await page.route(`**/api/sessions/${session.id}/artifacts/${name}`, (route) => {
          void route.fulfill({
            status: 200,
            contentType: "image/svg+xml",
            body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="gray"/></svg>`,
          });
        });
      }
      await page.goto(`/sessions/${session.id}`);
      await previewPhoneArtifact(page, "portrait.svg");

      const firstDialog = page.getByRole("dialog", { name: "Artifact preview portrait.svg" });
      await expect(firstDialog).toBeVisible();
      await expect(firstDialog.getByAltText("portrait.svg")).toBeVisible();
      const viewportWidth = page.viewportSize()?.width ?? 0;

      const dialogBox = await firstDialog.boundingBox();
      expect(dialogBox?.x).toBeCloseTo(0, 0);
      expect(dialogBox?.width).toBeCloseTo(viewportWidth, 0);
      const portraitBox = await firstDialog.getByAltText("portrait.svg").boundingBox();
      expect(portraitBox?.width).toBeCloseTo(viewportWidth, 0);

      await expect(firstDialog.getByRole("button", { name: "Zoom in" })).toBeHidden();
      // Header prev/next exist; no side arrow columns, so the surface spans the viewport.
      const headerPrevious = firstDialog.getByRole("button", { name: "Previous artifact" });
      const headerNext = firstDialog.getByRole("button", { name: "Next artifact" });
      await expect(headerPrevious).toHaveCount(1);
      await expect(headerNext).toHaveCount(1);
      await expect(headerPrevious).toBeDisabled();
      await expect(headerNext).toBeEnabled();
      const headerNextBox = await headerNext.boundingBox();
      expect(headerNextBox?.y).toBeLessThan(80);
      const imageSurfaceBox = await firstDialog
        .getByLabel("Artifact preview surface")
        .boundingBox();
      expect(imageSurfaceBox?.x).toBeCloseTo(0, 0);
      expect(imageSurfaceBox?.width).toBeCloseTo(viewportWidth, 0);
      await expect(firstDialog.getByText("1 / 2", { exact: true })).toBeVisible();
      await expect(firstDialog.getByText(/ · image · /)).not.toBeVisible();
      await expect(
        firstDialog.getByRole("heading", { name: "portrait.svg" }).locator("../.."),
      ).toHaveCSS("padding-top", "6px");

      const surfaceBox = await firstDialog.getByLabel("Artifact preview surface").boundingBox();
      if (!surfaceBox) throw new Error("Artifact preview surface missing bounds");
      const midY = surfaceBox.y + surfaceBox.height * 0.6;
      const tapAt = (fraction: number) =>
        page.touchscreen.tap(surfaceBox.x + surfaceBox.width * fraction, midY);
      const close = firstDialog.getByRole("button", { name: "Close artifact preview" });

      const artifactsDir = process.env.SPUR_SESSION_ARTIFACTS_DIR;
      const shotDir = artifactsDir ? join(artifactsDir, "mobile-artifact-viewer") : null;
      if (shotDir) {
        mkdirSync(shotDir, { recursive: true });
        await page.screenshot({ path: join(shotDir, "image.png") });
      }

      await tapAt(0.5);
      await expect(close).toBeHidden();
      if (shotDir) await page.screenshot({ path: join(shotDir, "image-immersive.png") });
      await tapAt(0.5);
      await expect(close).toBeVisible();

      await tapAt(0.1);
      await expect(firstDialog).toBeVisible();
      await expect(firstDialog.getByText("1 / 2", { exact: true })).toBeVisible();

      await tapAt(0.9);
      const secondDialog = page.getByRole("dialog", { name: "Artifact preview landscape.svg" });
      await expect(secondDialog).toBeVisible();
      await expect(secondDialog.getByText("2 / 2", { exact: true })).toBeVisible();
      await expect(
        secondDialog.getByRole("button", { name: "Close artifact preview" }),
      ).toBeVisible();
      const landscapeBox = await secondDialog.getByAltText("landscape.svg").boundingBox();
      expect(landscapeBox?.width).toBeCloseTo(viewportWidth, 0);

      await expect(secondDialog.getByRole("button", { name: "Next artifact" })).toBeDisabled();
      await secondDialog.getByRole("button", { name: "Previous artifact" }).tap();
      await expect(firstDialog).toBeVisible();
      await expect(firstDialog.getByText("1 / 2", { exact: true })).toBeVisible();
      await firstDialog.getByRole("button", { name: "Next artifact" }).tap();
      await expect(secondDialog).toBeVisible();
      await expect(secondDialog.getByText("2 / 2", { exact: true })).toBeVisible();
    } finally {
      await context.close();
    }
  });

  test("320px phone lightbox header keeps every action inside the viewport", async ({
    browser,
  }) => {
    const context = await browser.newContext({
      ...devices["iPhone 13"],
      viewport: { width: 320, height: 844 },
    });
    await installApiRouteGuardsOnContext(context);
    const page = await context.newPage();
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: () => Promise.reject(new Error("denied")) },
      });
      document.execCommand = () => false;
    });
    const names = Array.from({ length: 12 }, (_, index) => `notes-${index + 1}.txt`);
    const session = makeWorkingSession({
      id: "detail-s4b-narrow-header",
      artifacts: names.map((name) => ({
        id: name,
        name,
        size: 64,
        mimeType: "text/plain; charset=utf-8",
        kind: "text" as const,
        origin: "intentional" as const,
        createdAt: "2026-04-02T10:00:00.000Z",
        updatedAt: "2026-04-02T10:00:00.000Z",
      })),
    });

    try {
      await mockSessionDetail(page, session);
      await page.route(`**/api/sessions/${session.id}/artifacts/*`, (route) => {
        void route.fulfill({
          status: 200,
          contentType: "text/plain; charset=utf-8",
          body: "narrow header text",
        });
      });
      await page.goto(`/sessions/${session.id}`);
      await previewPhoneArtifact(page, "notes-12.txt");

      const dialog = page.getByRole("dialog", { name: "Artifact preview notes-12.txt" });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByText("12 / 12", { exact: true })).toBeVisible();
      await expect(dialog.getByText("narrow header text")).toBeVisible();

      const expectActionsInViewport = async () => {
        for (const locator of [
          dialog.getByRole("button", { name: /^Copy/ }),
          dialog.getByRole("link", { name: "Download notes-12.txt" }),
          dialog.getByRole("button", { name: "Close artifact preview" }),
        ]) {
          const box = await locator.boundingBox();
          expect(box).not.toBeNull();
          if (!box) throw new Error("Header action missing bounds");
          expect(box.x).toBeGreaterThanOrEqual(0);
          expect(box.x + box.width).toBeLessThanOrEqual(320);
          expect(box.width).toBeCloseTo(32, 0);
        }
      };

      await expect(dialog.getByRole("button", { name: "Copy notes-12.txt" })).toBeVisible();
      await expectActionsInViewport();

      await dialog.getByRole("button", { name: "Copy notes-12.txt" }).tap();
      await expect(
        dialog.getByRole("button", { name: "Copy failed for notes-12.txt" }),
      ).toBeVisible();
      await expectActionsInViewport();
    } finally {
      await context.close();
    }
  });

  test("mobile artifact grid shows two columns with 16px pane gutters", async ({ browser }) => {
    const context = await browser.newContext({ ...devices["iPhone 13"] });
    await installApiRouteGuardsOnContext(context);
    const page = await context.newPage();
    const session = makeWorkingSession({
      id: "detail-s4b-mobile-grid",
      artifacts: ["one.png", "two.png", "three.png"].map((name) => ({
        id: name,
        name,
        size: 1024,
        mimeType: "image/png",
        kind: "image" as const,
        origin: "intentional" as const,
        createdAt: "2026-04-02T10:00:00.000Z",
        updatedAt: "2026-04-02T10:00:00.000Z",
      })),
    });

    try {
      await mockSessionDetail(page, session);
      await page.goto(`/sessions/${session.id}`);
      const pane = await openPhonePane(page, "Artifacts");
      const grid = await pane.locator("[data-artifact-collection]").boundingBox();
      const first = await pane.getByLabel(/artifact one\.png$/).boundingBox();
      const second = await pane.getByLabel(/artifact two\.png$/).boundingBox();
      const third = await pane.getByLabel(/artifact three\.png$/).boundingBox();
      if (!grid || !first || !second || !third) throw new Error("Artifact grid missing bounds");
      expect(grid.x).toBe(16);
      expect(grid.x + grid.width).toBe((page.viewportSize()?.width ?? 0) - 16);
      expect(second.y).toBeCloseTo(first.y, 0);
      expect(second.x - first.x - first.width).toBeCloseTo(8, 0);
      expect(third.x).toBeCloseTo(first.x, 0);
      expect(third.y).toBeGreaterThan(first.y);
    } finally {
      await context.close();
    }
  });

  test("desktop session workspace keeps 24px gutters beside the full-width status strip", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const session = makeWorkingSession({ id: "detail-s4b-desktop-padding" });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);
    const workspace = page.locator("[data-session-workspace]");
    const strip = page.locator("[data-session-strip]");
    await expect(workspace).toBeVisible();
    await expect(strip).toBeVisible();
    const gutters = (target: Locator) =>
      target.evaluate((element) => {
        const { left, right } = element.getBoundingClientRect();
        return { left, right: document.documentElement.clientWidth - right };
      });
    expect(await gutters(workspace)).toEqual({ left: 24, right: 24 });
    expect(await gutters(strip)).toEqual({ left: 0, right: 0 });
  });

  test("shows agent artifacts by default and reveals system artifacts only after toggle", async ({
    page,
  }) => {
    const session = makeWorkingSession({
      id: "detail-s4b-2",
      artifacts: [
        {
          id: "agent-output.txt",
          name: "agent-output.txt",
          size: 3200,
          mimeType: "text/plain; charset=utf-8",
          kind: "download",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
        {
          id: "agent-history.jsonl",
          name: "agent-history.jsonl",
          size: 2200,
          mimeType: "application/octet-stream",
          kind: "download",
          origin: "automatic",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
      ],
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    await showArtifacts(page);
    await expect(page.getByRole("button", { name: "Agent (1)" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(page.getByText("agent-output.txt")).toBeVisible();
    await expect(page.getByText("agent-history.jsonl")).toHaveCount(0);

    await page.getByRole("button", { name: "System (1)" }).click();

    await expect(page.getByText("agent-history.jsonl")).toBeVisible();
    await expect(page.getByText("agent-output.txt")).toHaveCount(0);
  });

  test("shows user-added artifacts only in the attached view", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-s4b-3",
      artifacts: [
        {
          id: "agent-output.txt",
          name: "agent-output.txt",
          size: 3200,
          mimeType: "text/plain; charset=utf-8",
          kind: "download",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
        {
          id: "later-upload.png",
          name: "later-upload.png",
          size: 2200,
          mimeType: "image/png",
          kind: "image",
          origin: "intentional",
          addedByUser: true,
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
      ],
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    await showArtifacts(page);
    await expect(page.getByText("agent-output.txt")).toBeVisible();
    await expect(page.getByText("later-upload.png")).toHaveCount(0);

    await page.getByRole("button", { name: "Attached (1)" }).click();

    await expect(page.getByText("later-upload.png")).toBeVisible();
    const attachedCard = page.getByRole("article", {
      name: "Attached Image artifact later-upload.png",
    });
    await expect(attachedCard).toBeVisible();
    await expect(attachedCard.getByText("Attached Image")).toBeVisible();
    await expect(attachedCard.getByText("PNG", { exact: true })).toBeVisible();
    await expect(page.getByText("agent-output.txt")).toHaveCount(0);
  });

  test("resets to agent view after navigating to another session", async ({ page }) => {
    const firstSession = makeWorkingSession({
      id: "detail-s4b-4",
      artifacts: [
        {
          id: "agent-first.txt",
          name: "agent-first.txt",
          size: 3200,
          mimeType: "text/plain; charset=utf-8",
          kind: "download",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
        {
          id: "agent-history-first.jsonl",
          name: "agent-history-first.jsonl",
          size: 2200,
          mimeType: "application/octet-stream",
          kind: "download",
          origin: "automatic",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
      ],
    });
    const secondSession = makeWorkingSession({
      id: "detail-s4b-5",
      artifacts: [
        {
          id: "agent-second.txt",
          name: "agent-second.txt",
          size: 4200,
          mimeType: "text/plain; charset=utf-8",
          kind: "download",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
      ],
    });
    await mockSessionDetail(page, firstSession);
    await mockSessionDetail(page, secondSession);

    await page.goto(`/sessions/${firstSession.id}`);
    await showArtifacts(page);
    await page.getByRole("button", { name: "System (1)" }).click();
    await expect(page.getByText("agent-history-first.jsonl")).toBeVisible();

    await page.goto(`/sessions/${secondSession.id}`);
    await showArtifacts(page);

    await expect(page.getByText("agent-second.txt")).toBeVisible();
    await expect(page.getByText("agent-history-first.jsonl")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /system \(/i })).toHaveCount(0);
  });

  test("switches the artifacts panel between grid and list and persists the mode", async ({
    page,
  }) => {
    const session = makeWorkingSession({
      id: "detail-s4b-mode",
      artifacts: [
        {
          id: "shot.png",
          name: "shot.png",
          size: 1024,
          mimeType: "image/png",
          kind: "image",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
        {
          id: "trace.log",
          name: "trace.log",
          size: 4096,
          mimeType: "text/plain; charset=utf-8",
          kind: "download",
          origin: "intentional",
          createdAt: "2026-04-02T09:00:00.000Z",
          updatedAt: "2026-04-02T09:00:00.000Z",
        },
      ],
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    await showArtifacts(page);
    await expect(page.getByAltText("shot.png")).toBeVisible();
    await expect(page.getByRole("table")).toHaveCount(0);

    await page.getByRole("button", { name: "List" }).click();
    await expect(page.getByRole("table")).toBeVisible();
    await expect(page.getByRole("columnheader", { name: "Name" })).toBeVisible();
    await expect(page.getByRole("columnheader", { name: "Size" })).toBeVisible();
    await expect(page.getByRole("columnheader", { name: "Type" })).toBeVisible();
    await expect(page.getByRole("columnheader", { name: "Updated" })).toBeVisible();

    await page.reload();
    await showArtifacts(page);
    await expect(page.getByRole("table")).toBeVisible();
  });

  test("bounds grid and list scrolling and locks the page until Artifacts closes", async ({
    page,
  }) => {
    const session = makeWorkingSession({
      id: "detail-s4b-scroll-boundary",
      artifacts: Array.from({ length: 40 }, (_, index) => ({
        id: `artifact-${index}.txt`,
        name: `artifact-${index}.txt`,
        size: 100 + index,
        mimeType: "text/plain; charset=utf-8",
        kind: "download" as const,
        origin: "intentional" as const,
        createdAt: "2026-04-02T10:00:00.000Z",
        updatedAt: "2026-04-02T10:00:00.000Z",
      })),
    });
    await mockSessionDetail(page, session);
    await page.setViewportSize({ width: 390, height: 640 });
    await page.goto(`/sessions/${session.id}`);

    const main = page.locator("[data-session-page]");
    const pane = await openPhonePane(page, "Artifacts");
    await expect(main).toHaveCSS("overflow-y", "hidden");
    await expect(page.locator("html")).toHaveCSS("overflow-y", "hidden");
    const collection = pane.locator("[data-artifact-collection]");
    const grid = pane.getByRole("button", { name: "Grid", exact: true });
    await expect(collection).toBeVisible();
    for (const mode of ["Grid", "List"]) {
      const button = pane.getByRole("button", { name: mode, exact: true });
      await button.click();
      await expect(button).toHaveAttribute("aria-pressed", "true");
      const viewControlsTop = (await grid.boundingBox())?.y;
      const geometry = await collection.evaluate((element) => {
        const style = getComputedStyle(element);
        element.scrollTop = element.scrollHeight;
        return {
          clientHeight: element.clientHeight,
          overscrollBehaviorY: style.overscrollBehaviorY,
          scrollHeight: element.scrollHeight,
          scrollTop: element.scrollTop,
        };
      });
      expect(geometry.clientHeight).toBeLessThanOrEqual(Math.min(576, 640 * 0.55) + 1);
      expect(geometry.scrollHeight).toBeGreaterThan(geometry.clientHeight);
      expect(geometry.scrollTop).toBeGreaterThan(0);
      expect(geometry.overscrollBehaviorY).toBe("auto");
      const lastArtifact = collection.getByText("artifact-39.txt", { exact: true });
      await expect(lastArtifact).toBeVisible();
      const lastArtifactIntersects = await lastArtifact.evaluate((element) => {
        const artifactRect = element.getBoundingClientRect();
        const collectionRect = element
          .closest("[data-artifact-collection]")
          ?.getBoundingClientRect();
        return Boolean(
          collectionRect &&
          artifactRect.bottom > collectionRect.top &&
          artifactRect.top < collectionRect.bottom,
        );
      });
      expect(lastArtifactIntersects).toBe(true);
      expect((await grid.boundingBox())?.y).toBe(viewControlsTop);
    }

    await collection.hover();
    const pageScroll = () => main.evaluate((element) => [element.scrollTop, window.scrollY]);
    const before = await pageScroll();
    await page.mouse.wheel(0, 600);
    await pane.getByRole("button", { name: "Back", exact: true }).click();
    await expect(pane).toBeHidden();
    await expect(main).toHaveCSS("overflow-y", "auto");
    await expect(page.locator("html")).not.toHaveCSS("overflow-y", "hidden");
    expect(await pageScroll()).toEqual(before);
    const views = page.getByRole("navigation", { name: "Agent views" });
    await expect(views.getByRole("button", { name: /^Artifacts/ })).toBeFocused();
  });

  test("keeps few and zero artifact collections at intrinsic height", async ({ page }) => {
    const fewSession = makeWorkingSession({
      id: "detail-s4b-few-artifacts",
      artifacts: [
        {
          id: "only.txt",
          name: "only.txt",
          size: 100,
          mimeType: "text/plain; charset=utf-8",
          kind: "download",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
      ],
    });
    const zeroSession = makeWorkingSession({
      id: "detail-s4b-zero-artifacts",
      artifacts: [],
      slots: { title: "No artifacts", links: [] },
    });
    await mockSessionDetail(page, fewSession);
    await mockSessionDetail(page, zeroSession);
    await page.setViewportSize({ width: 390, height: 640 });
    await page.goto(`/sessions/${fewSession.id}`);

    const pane = await openPhonePane(page, "Artifacts");
    const collection = pane.locator("[data-artifact-collection]");
    await expect(collection).toBeVisible();
    const geometry = await collection.evaluate((element) => ({
      clientHeight: element.clientHeight,
      scrollHeight: element.scrollHeight,
    }));
    expect(geometry.scrollHeight).toBeLessThanOrEqual(geometry.clientHeight + 1);
    expect(geometry.clientHeight).toBeLessThan(640 * 0.55);

    await page.goto(`/sessions/${zeroSession.id}`);
    await expect(page.getByRole("heading", { name: "No artifacts", exact: true })).toBeVisible();
    const views = page.getByRole("navigation", { name: "Agent views" });
    await expect(views).toBeVisible();
    await expect(views.getByRole("button", { name: /^Artifacts/ })).toHaveCount(0);
    await expect(page.locator("[data-artifact-collection]")).toHaveCount(0);
  });

  test("sorts the artifact list by every column", async ({ page }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem("spur:artifact-view-mode", "list");
    });
    const session = makeWorkingSession({
      id: "detail-s4b-sort",
      artifacts: [
        {
          id: "beta.txt",
          name: "beta.txt",
          size: 300,
          mimeType: "text/plain; charset=utf-8",
          kind: "text",
          origin: "intentional",
          createdAt: "2026-04-02T09:00:00.000Z",
          updatedAt: "2026-04-02T09:00:00.000Z",
        },
        {
          id: "alpha.txt",
          name: "alpha.txt",
          size: 100,
          mimeType: "text/plain; charset=utf-8",
          kind: "download",
          origin: "intentional",
          createdAt: "2026-04-02T11:00:00.000Z",
          updatedAt: "2026-04-02T11:00:00.000Z",
        },
        {
          id: "gamma.png",
          name: "gamma.png",
          size: 200,
          mimeType: "image/png",
          kind: "image",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
      ],
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);
    const table = page.getByRole("table");
    await showArtifacts(page);
    await expect(table).toBeVisible();

    const rowName = (index: number) =>
      table.locator("tbody").getByRole("row").nth(index).getByRole("cell").first().innerText();
    const sortBy = (name: string) =>
      table.getByRole("columnheader", { name, exact: true }).getByRole("button").click();

    await expect
      .poll(async () => [await rowName(0), await rowName(1), await rowName(2)])
      .toEqual(["alpha.txt", "gamma.png", "beta.txt"]);

    await sortBy("Name");
    await expect
      .poll(async () => [await rowName(0), await rowName(1), await rowName(2)])
      .toEqual(["alpha.txt", "beta.txt", "gamma.png"]);

    await sortBy("Name");
    await expect
      .poll(async () => [await rowName(0), await rowName(1), await rowName(2)])
      .toEqual(["gamma.png", "beta.txt", "alpha.txt"]);

    await sortBy("Size");
    await expect
      .poll(async () => [await rowName(0), await rowName(1), await rowName(2)])
      .toEqual(["beta.txt", "gamma.png", "alpha.txt"]);

    await sortBy("Size");
    await expect
      .poll(async () => [await rowName(0), await rowName(1), await rowName(2)])
      .toEqual(["alpha.txt", "gamma.png", "beta.txt"]);

    await sortBy("Type");
    await expect
      .poll(async () => [await rowName(0), await rowName(1), await rowName(2)])
      .toEqual(["alpha.txt", "gamma.png", "beta.txt"]);

    await sortBy("Type");
    await expect
      .poll(async () => [await rowName(0), await rowName(1), await rowName(2)])
      .toEqual(["beta.txt", "gamma.png", "alpha.txt"]);

    await sortBy("Updated");
    await expect
      .poll(async () => [await rowName(0), await rowName(1), await rowName(2)])
      .toEqual(["alpha.txt", "gamma.png", "beta.txt"]);

    await sortBy("Updated");
    await expect
      .poll(async () => [await rowName(0), await rowName(1), await rowName(2)])
      .toEqual(["beta.txt", "gamma.png", "alpha.txt"]);

    await page.reload();
    await showArtifacts(page);
    await expect(table).toBeVisible();
    await expect
      .poll(async () => [await rowName(0), await rowName(1), await rowName(2)])
      .toEqual(["alpha.txt", "gamma.png", "beta.txt"]);
  });

  test("opens the same artifact viewer from a list row", async ({ page }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem("spur:artifact-view-mode", "list");
    });
    const session = makeWorkingSession({
      id: "detail-s4b-list-view",
      artifacts: [
        {
          id: "shot.png",
          name: "shot.png",
          size: 1024,
          mimeType: "image/png",
          kind: "image",
          origin: "intentional",
          createdAt: "2026-04-02T10:00:00.000Z",
          updatedAt: "2026-04-02T10:00:00.000Z",
        },
      ],
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);
    await showArtifacts(page);
    await expect(page.getByRole("table")).toBeVisible();

    await page.getByRole("button", { name: "Preview shot.png" }).click();
    await expect(page.getByRole("dialog", { name: "Artifact preview shot.png" })).toBeVisible();
  });
});

// S5: Runtime sidebar
test.describe("S5: Runtime sidebar", () => {
  async function openPhoneRuntime(page: Page) {
    await page.getByRole("button", { name: "Runtime", exact: true }).click();
    return page.getByRole("dialog", { name: "Runtime", exact: true });
  }

  test("Created and Last activity fields visible", async ({ page }) => {
    const session = makeWorkingSession({ id: "detail-s5-1" });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    await revealDetails(page, "Runtime & Access");
    await expect(page.getByText("Created")).toBeVisible();
    await expect(page.getByText("Last activity")).toBeVisible();
  });

  test("Worktree path visible", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-s5-2",
      worktreePath: "/tmp/worktrees/detail-s5-2",
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    await revealDetails(page, "Runtime & Access");
    await expect(page.getByText("Worktree path")).toBeVisible();
    await expect(page.getByText(/worktrees\/detail-s5-2/)).toBeVisible();
  });

  test("token usage states render and an exhausted session cannot restore", async ({ page }) => {
    test.setTimeout(120_000);
    const capture = async (name: string) => {
      const artifacts = process.env.SPUR_SESSION_ARTIFACTS_DIR;
      if (!artifacts) return;
      mkdirSync(join(artifacts, "token-count"), { recursive: true });
      await page.getByText("Tokens", { exact: true }).scrollIntoViewIfNeeded();
      const card = page.getByRole("tooltip");
      if (await card.isVisible()) {
        await expect
          .poll(async () => {
            const bounds = await card.boundingBox();
            return bounds
              ? bounds.y >= 0 && bounds.y + bounds.height <= (page.viewportSize()?.height ?? 0)
              : false;
          })
          .toBe(true);
      }
      await page.screenshot({ path: join(artifacts, "token-count", `${name}.png`) });
    };
    const sessions = [
      makeWorkingSession({
        id: "detail-s5-token-waiting",
        tokenUsageView: {
          status: "waiting",
          provider: "claude",
          budget: 2_000,
          exhausted: false,
        },
      }),
      makeWorkingSession({
        id: "detail-s5-token-available",
        tokenUsageView: {
          status: "available",
          provider: "claude",
          inputTokens: 1_000,
          outputTokens: 234,
          totalTokens: 1_234,
          cacheReadInputTokens: 300,
          cacheWriteInputTokens: 200,
          reasoningOutputTokens: 34,
          cacheWrite5mInputTokens: 50,
          cacheWrite1hInputTokens: 150,
          budget: 2_000,
          exhausted: false,
        },
        tokenBudgetView: {
          budget: 2_000,
          knownTotalTokens: 1_234,
          exhausted: false,
          enforced: true,
        },
      }),
      makeWorkingSession({
        id: "detail-s5-token-unavailable",
        agent: "cursor",
        tokenUsageView: {
          status: "unavailable",
          provider: "cursor",
          reason: "structured_usage_unavailable",
          budget: 2_000,
          exhausted: false,
          unenforced: true,
        },
      }),
      makeStoppedSession({
        id: "detail-s5-token-exhausted",
        stopReason: "token_budget",
        tokenUsageView: {
          status: "available",
          provider: "codex",
          inputTokens: 1_700,
          outputTokens: 300,
          totalTokens: 2_000,
          budget: 2_000,
          exhausted: true,
        },
        tokenBudgetView: {
          budget: 2_000,
          knownTotalTokens: 2_000,
          exhausted: true,
          enforced: true,
        },
      }),
      makeStoppedSession({
        id: "detail-s5-main-only-exhausted",
        tokenUsageView: {
          status: "available",
          provider: "codex",
          inputTokens: 75,
          outputTokens: 25,
          totalTokens: 100,
          budget: 100,
          exhausted: true,
        },
        tokenBudgetView: { budget: 100, knownTotalTokens: 100, exhausted: true, enforced: true },
      }),
      makeWorkingSession({
        id: "detail-s5-token-warn-only",
        tokenUsageView: {
          status: "available",
          provider: "codex",
          inputTokens: 75,
          outputTokens: 25,
          totalTokens: 100,
          exhausted: false,
        },
        tokenBudgetView: {
          budget: 100,
          knownTotalTokens: 100,
          exhausted: true,
          enforced: true,
          warnOnly: true,
        },
      }),
      makeWorkingSession({
        id: "detail-s5-cursor-measured",
        agent: "cursor",
        tokenUsageView: {
          status: "available",
          provider: "cursor",
          inputTokens: 80,
          outputTokens: 20,
          totalTokens: 100,
          exhausted: false,
        },
        tokenBudgetView: { knownTotalTokens: 100, exhausted: false, enforced: true },
      }),
    ];
    for (const session of sessions) await mockSessionDetail(page, session);

    await page.goto("/sessions/detail-s5-token-waiting");
    await revealDetails(page, "Runtime & Access");
    await expect(page.getByLabel("Tokens: unavailable")).toHaveText("—");
    await capture("idle");
    await page.goto("/sessions/detail-s5-token-available");
    await revealDetails(page, "Runtime & Access");
    await expect(page.getByText("1.2K / 2K")).toBeVisible();
    await page.getByLabel("Tokens: 1,234").focus();
    await expect(page.getByRole("tooltip")).toContainText("Cache read");
    await capture("available-focus");
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    await capture("available-light");
    await page.setViewportSize({ width: 390, height: 844 });
    const phoneRuntime = await openPhoneRuntime(page);
    await phoneRuntime.getByLabel("Tokens: 1,234").click();
    await expect(page.getByRole("tooltip")).toBeVisible();
    await capture("available-mobile");
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/sessions/detail-s5-cursor-measured");
    await revealDetails(page, "Runtime & Access");
    await expect(page.getByText("100", { exact: true })).toBeVisible();
    await page.goto("/sessions/detail-s5-token-unavailable");
    await revealDetails(page, "Runtime & Access");
    await expect(page.getByLabel("Tokens: unavailable")).toHaveText("—");
    await capture("unavailable");
    await page.goto("/sessions/detail-s5-token-exhausted");
    await selectSessionChat(page);
    await revealDetails(page, "Runtime & Access");
    await expect(page.getByText("2K / 2K")).toBeVisible();
    await page.getByLabel("Tokens: 2,000").focus();
    await capture("budget-hit");
    await expect(page.getByText("Not accepting input. Token budget limit hit.")).toBeVisible();
    await expect(page.getByText("Not accepting input. Restore to continue.")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Restore" })).toHaveCount(0);
    await page.goto("/sessions/detail-s5-main-only-exhausted");
    await selectSessionChat(page);
    await revealDetails(page, "Runtime & Access");
    await expect(page.getByText("100 / 100")).toBeVisible();
    await expect(page.getByText("Not accepting input. Token budget limit hit.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Restore" })).toHaveCount(0);
    await page.goto("/sessions/detail-s5-token-warn-only");
    await selectSessionChat(page);
    await revealDetails(page, "Runtime & Access");
    const warnOnlyCount = page.getByLabel("Tokens: 100", { exact: true });
    await expect(warnOnlyCount).toHaveAttribute("style", /--color-status-error/);
    await expect(warnOnlyCount).toHaveClass(/font-bold/);
    await warnOnlyCount.focus();
    await expect(page.getByRole("tooltip")).toContainText("Token budget reached");
    await expect(page.getByText(/Not accepting input/)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Send now" })).toBeVisible();
  });

  test("pre-flight components stay separate from main usage and exhaust Restore", async ({
    page,
  }, testInfo) => {
    const session = makeStoppedSession({
      id: "detail-preflight-exhausted",
      tokenUsageView: {
        status: "available",
        provider: "codex",
        inputTokens: 60,
        outputTokens: 20,
        totalTokens: 80,
        exhausted: false,
      },
      preflightTokenUsageView: {
        status: "partial",
        inputTokens: 15,
        outputTokens: 5,
        totalTokens: 20,
        cacheReadInputTokens: 0,
        cacheWriteInputTokens: 5,
        reasoningOutputTokens: 2,
        cacheWrite5mInputTokens: 5,
        attemptCount: 2,
        unknownAttemptCount: 1,
        providerIterationCount: 3,
        byProvider: { claude: { totalTokens: 20 } },
      },
      tokenBudgetView: {
        budget: 100,
        knownTotalTokens: 100,
        exhausted: true,
        enforced: false,
        reason: "preflight_unknown",
      },
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    await revealDetails(page, "Runtime & Access");
    const runtime = page.getByText("Runtime & Access", { exact: true }).locator("..");
    await expect(runtime.locator("dt", { hasText: /^Tokens$/ })).toHaveCount(1);
    await expect(runtime.getByText("≥100 / 100")).toBeVisible();
    await runtime.getByLabel("Tokens: at least 100").hover();
    const card = page.getByRole("tooltip");
    await expect(card.getByRole("columnheader", { name: "Pre-flight" })).toBeVisible();
    await expect(card.getByRole("columnheader", { name: "Main" })).toBeVisible();
    await expect(card.getByRole("row", { name: "Total 20 80" })).toBeVisible();
    await expect(card.getByRole("row", { name: "Cache read 0 ?" })).toBeVisible();
    await expect(card.getByRole("row", { name: "Cache write 5m 5 ?" })).toBeVisible();
    await expect(card.getByText("Cache write 1h")).toHaveCount(0);
    await expect(card.getByText("Pre-flight status").locator("..")).toContainText("partial");
    await expect(card.getByText("Pre-flight attempts").locator("..")).toContainText("2");
    await expect(card.getByText("Unknown attempts").locator("..")).toContainText("1");
    await expect(card.getByText("Provider iterations").locator("..")).toContainText("3");
    await expect(card.getByText("Pre-flight Claude").locator("..")).toContainText("20");
    await expect(card.getByText("Token budget reached")).toBeVisible();
    await expect(page.getByText("Not accepting input. Token budget limit hit.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Restore" })).toHaveCount(0);
    const artifacts = process.env.SPUR_SESSION_ARTIFACTS_DIR;
    if (artifacts) {
      mkdirSync(join(artifacts, "token-ui"), { recursive: true });
      await page.screenshot({
        path: join(artifacts, "token-ui", "preflight-detail.png"),
        fullPage: true,
      });
    } else {
      await page.screenshot({ path: testInfo.outputPath("preflight-detail.png"), fullPage: true });
    }
    await page.setViewportSize({ width: 390, height: 844 });
    const phoneRuntime = await openPhoneRuntime(page);
    const count = phoneRuntime.getByLabel("Tokens: at least 100");
    await count.focus();
    await expect
      .poll(() =>
        card.evaluate((element) => {
          const { left, top, right, bottom } = element.getBoundingClientRect();
          return (
            left >= 0 &&
            top >= 0 &&
            right <= window.innerWidth &&
            bottom <= window.innerHeight &&
            [left + 4, right - 4].every((x) =>
              [top + 4, bottom - 4].every((y) => element.contains(document.elementFromPoint(x, y))),
            )
          );
        }),
      )
      .toBe(true);
    if (artifacts) {
      mkdirSync(join(artifacts, "token-count"), { recursive: true });
      await page.screenshot({ path: join(artifacts, "token-count", "preflight-mobile-focus.png") });
      await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
      await page.screenshot({ path: join(artifacts, "token-count", "preflight-mobile-light.png") });
    }
    await page.keyboard.press("Escape");
    await expect(card).toHaveCount(0);
    await expect(count).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(phoneRuntime).toHaveCount(0);
    await openPhoneRuntime(page);
    await count.focus();
    await expect(card).toBeVisible();
    await page.setViewportSize({ width: 390, height: 270 });
    await expect(count).not.toBeInViewport();
    await expect(card).toHaveCount(0);
    await expect(count).not.toHaveAttribute("aria-describedby");
  });

  test.describe("budget approval evidence", () => {
    test("budget approval shows loading, error, and resumed states", async ({ page }, testInfo) => {
      const session = makeStoppedSession({
        id: "budget-approval",
        status: "budget_limited",
        state: "budget_limited",
        tokenBudgetView: { budget: 100, knownTotalTokens: 100, exhausted: true, enforced: true },
      });
      await mockSessionDetail(page, session);
      let release: (() => void) | undefined;
      let attempts = 0;
      const restoreBodies: { operationId: string; overrideTokenBudget: true }[] = [];
      await page.route(`**/api/sessions/${session.id}/restore`, async (route) => {
        expect(route.request().method()).toBe("POST");
        expect(route.request().headers()["content-type"]).toBe("application/json");
        const body = route.request().postDataJSON() as {
          operationId: string;
          overrideTokenBudget: true;
        };
        expect(body).toEqual({ operationId: body.operationId, overrideTokenBudget: true });
        restoreBodies.push(body);
        attempts += 1;
        session.lifecycle = lifecycleReceipt(
          body.operationId,
          session.id,
          "restore",
          "pending",
          attempts * 2 - 1,
        );
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        if (attempts === 1) {
          session.lifecycle = lifecycleReceipt(
            body.operationId,
            session.id,
            "restore",
            "failed",
            2,
          );
          await route.fulfill({
            status: 500,
            json: { error: "Approval failed; retry", lifecycle: session.lifecycle },
          });
        } else {
          session.status = "running";
          session.state = "working";
          session.runtimeAlive = true;
          session.tokenBudgetView = {
            budget: 100,
            knownTotalTokens: 100,
            exhausted: false,
            enforced: false,
            overridden: true,
          };
          session.lifecycle = lifecycleReceipt(
            body.operationId,
            session.id,
            "restore",
            "succeeded",
            4,
          );
          await route.fulfill({ status: 200, json: session });
        }
      });
      const capture = async (state: string) => {
        const directory = process.env.SPUR_SESSION_ARTIFACTS_DIR;
        if (directory) mkdirSync(join(directory, "budget-approval-ui"), { recursive: true });
        await page.screenshot({
          path: directory
            ? join(directory, "budget-approval-ui", `${state}.png`)
            : testInfo.outputPath(`${state}.png`),
          fullPage: true,
        });
      };
      await page.goto(`/sessions/${session.id}`);
      const status = sessionStatus(page);
      await expect(status).toContainText("BUDGET LIMITED");
      await selectSessionChat(page);
      await expect(page.getByText("Not accepting input. Token budget limit hit.")).toBeVisible();
      await capture("limited");
      const pendingRead = page.waitForResponse(async (response) => {
        if (
          new URL(response.url()).pathname !== `/api/sessions/${session.id}` ||
          response.request().method() !== "GET"
        )
          return false;
        const current = (await response.json()) as typeof session;
        return (
          current.lifecycle.operation?.operationId === restoreBodies[0]?.operationId &&
          current.lifecycle.operation?.phase === "pending"
        );
      });
      await page.getByRole("button", { name: "Continue anyway" }).click();
      await expect.poll(() => Boolean(release)).toBe(true);
      const pendingSession = (await (await pendingRead).json()) as typeof session;
      expect(pendingSession.lifecycle).toEqual(
        lifecycleReceipt(restoreBodies[0].operationId, session.id, "restore", "pending", 1),
      );
      await expect(status).toContainText("starting");
      await expect(status).not.toContainText("working");
      await expect(page.getByRole("button", { name: "Agent actions" })).toBeDisabled();
      for (const name of ["Continue anyway", "Restore"]) {
        await expect(page.getByRole("button", { name, exact: true })).toHaveCount(0);
      }
      await expect(page.getByText("Not accepting input. Token budget limit hit.")).toBeVisible();
      await expect(page.getByPlaceholder("Message...")).toHaveCount(0);
      await capture("loading");
      const failedRead = page.waitForResponse(async (response) => {
        if (
          new URL(response.url()).pathname !== `/api/sessions/${session.id}` ||
          response.request().method() !== "GET"
        )
          return false;
        const current = (await response.json()) as typeof session;
        return (
          current.lifecycle.operation?.operationId === restoreBodies[0].operationId &&
          current.lifecycle.operation?.phase === "failed"
        );
      });
      release?.();
      const failedSession = (await (await failedRead).json()) as typeof session;
      expect(failedSession.lifecycle).toEqual(
        lifecycleReceipt(restoreBodies[0].operationId, session.id, "restore", "failed", 2),
      );
      await expect(page.getByText("Approval failed; retry")).toBeVisible();
      await expect(page.getByRole("button", { name: "Continue anyway" })).toBeEnabled();
      await capture("error");
      release = undefined;
      await page.getByRole("button", { name: "Continue anyway" }).click();
      await expect.poll(() => Boolean(release)).toBe(true);
      release?.();
      await expect(status).toHaveText("working");
      await expect(status).not.toContainText("starting");
      await revealDetails(page, "Runtime & Access");
      await expect(page.getByText("100 / 100")).toBeVisible();
      await expect(page.getByPlaceholder("Message...")).toBeEnabled();
      await page.getByLabel("Tokens: 100", { exact: true }).focus();
      await expect(page.getByText("100 of 100 · 100% · limit ignored")).toBeVisible();
      await expect(page.getByRole("button", { name: "Continue anyway" })).toHaveCount(0);
      await capture("resumed");
      expect(restoreBodies).toEqual([
        { operationId: restoreBodies[0].operationId, overrideTokenBudget: true },
        { operationId: restoreBodies[1].operationId, overrideTokenBudget: true },
      ]);
      expect(restoreBodies[1].operationId).not.toBe(restoreBodies[0].operationId);
      const video = page.video();
      const artifacts = process.env.SPUR_SESSION_ARTIFACTS_DIR;
      if (video && artifacts) {
        await page.close();
        await video.saveAs(join(artifacts, "budget-approval-ui", "approval.webm"));
      }
    });
  });

  test("unknown usage preserves normal Restore and active input", async ({ page }) => {
    const session = makeStoppedSession({
      id: "detail-preflight-unknown",
      status: "paused",
      tokenBudgetView: {
        budget: 100,
        knownTotalTokens: 20,
        exhausted: false,
        enforced: false,
        reason: "legacy_unknown",
      },
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);

    await revealDetails(page, "Runtime & Access");
    await page.getByLabel("Tokens: at least 20").focus();
    await expect(page.getByText("Budget not enforced · earlier usage unknown")).toBeVisible();
    await expect(page.getByRole("button", { name: "Restore" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Continue anyway" })).toHaveCount(0);
    await page.route(`**/api/sessions/${session.id}/restore`, async (route) => {
      expect(route.request().method()).toBe("POST");
      expect(route.request().headers()["content-type"]).toBe("application/json");
      const body = route.request().postDataJSON() as { operationId: string };
      expect(body).toEqual({ operationId: body.operationId });
      session.lifecycle = lifecycleReceipt(body.operationId, session.id, "restore", "pending", 1);
      session.status = "running";
      session.state = "working";
      session.runtimeAlive = true;
      session.lifecycle = lifecycleReceipt(body.operationId, session.id, "restore", "succeeded", 2);
      await route.fulfill({ status: 200, json: session });
    });
    await page.getByRole("button", { name: "Restore" }).click();
    await expect(page.getByPlaceholder("Message...")).toBeEnabled();
    await expect(page.getByText("≥20 / 100")).toBeVisible();
    await expect(page.getByRole("button", { name: "Continue anyway" })).toHaveCount(0);
  });

  test("ignored budget retains uncertainty without claiming enforcement unavailable", async ({
    page,
  }) => {
    const session = makeWorkingSession({
      id: "ignored-unknown",
      tokenBudgetView: {
        budget: 100,
        knownTotalTokens: 20,
        exhausted: false,
        enforced: false,
        overridden: true,
        reason: "preflight_unknown",
      },
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);
    await selectSessionChat(page);
    await revealDetails(page, "Runtime & Access");
    const count = page.getByLabel("Tokens: at least 20");
    await expect(count).toHaveText("≥20 / 100");
    await count.focus();
    await expect(page.getByText("20 of 100 · 20% · limit ignored")).toBeVisible();
    await expect(page.getByRole("tooltip").getByRole("table")).toHaveCount(0);
    await expect(page.getByText("Budget not enforced · pre-flight usage unknown")).toHaveCount(0);
    await expect(page.getByPlaceholder("Message...")).toBeEnabled();
    const artifacts = process.env.SPUR_SESSION_ARTIFACTS_DIR;
    if (artifacts) {
      mkdirSync(join(artifacts, "token-count"), { recursive: true });
      await page.screenshot({ path: join(artifacts, "token-count", "ignored-unknown.png") });
    }
  });

  for (const change of ["raised", "removed"] as const) {
    test(`a ${change} budget restores without a persistent override`, async ({ page }) => {
      const session = makeStoppedSession({
        id: `budget-${change}`,
        status: "budget_limited",
        state: "budget_limited",
        tokenBudgetView: {
          ...(change === "raised" ? { budget: 200 } : {}),
          knownTotalTokens: 100,
          exhausted: false,
          enforced: true,
        },
      });
      await mockSessionDetail(page, session);
      await page.route(`**/api/sessions/${session.id}/restore`, async (route) => {
        expect(route.request().method()).toBe("POST");
        expect(route.request().headers()["content-type"]).toBe("application/json");
        const body = route.request().postDataJSON() as { operationId: string };
        expect(body).toEqual({ operationId: body.operationId });
        session.lifecycle = lifecycleReceipt(body.operationId, session.id, "restore", "pending", 1);
        session.status = "running";
        session.state = "working";
        session.runtimeAlive = true;
        session.lifecycle = lifecycleReceipt(
          body.operationId,
          session.id,
          "restore",
          "succeeded",
          2,
        );
        await route.fulfill({ status: 200, json: session });
      });
      await page.goto(`/sessions/${session.id}`);
      await selectSessionChat(page);
      await expect(sessionStatus(page)).toContainText("BUDGET LIMITED");
      await expect(page.getByRole("button", { name: "Continue anyway" })).toHaveCount(0);
      const artifacts = process.env.SPUR_SESSION_ARTIFACTS_DIR;
      if (artifacts) {
        mkdirSync(join(artifacts, "budget-approval-ui"), { recursive: true });
        await page.screenshot({
          path: join(artifacts, "budget-approval-ui", `budget-${change}.png`),
          fullPage: true,
        });
      }
      await page.getByRole("button", { name: "Restore" }).click();
      await expect(page.getByPlaceholder("Message...")).toBeEnabled();
    });
  }

  test("copy workspace access entries are visible when configured", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-s5-3",
      workspaceAccess: {
        items: [
          {
            label: "Cursor",
            kind: "copy",
            value: "cursor --remote ssh-remote+100.80.107.19 /tmp/worktrees/detail-s5-3",
          },
        ],
      },
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    await revealDetails(page, "Runtime & Access");
    await expect(page.getByText("Cursor", { exact: true })).toBeVisible();
    await expect(
      page.getByText("cursor --remote ssh-remote+100.80.107.19 /tmp/worktrees/detail-s5-3"),
    ).toBeVisible();
  });

  test("workspace access copy action writes the command to clipboard and shows a toast", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const command = "cursor --remote ssh-remote+100.80.107.19 /tmp/worktrees/detail-s5-4";
    const session = makeWorkingSession({
      id: "detail-s5-4",
      workspaceAccess: {
        items: [{ label: "Cursor", kind: "copy", value: command }],
      },
    });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    await revealDetails(page, "Runtime & Access");
    await page.getByRole("button", { name: /^copy cursor$/i }).click();

    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(command);
    await expect(page.getByText("Cursor copied")).toBeVisible();
  });
});

for (const touch of [false, true]) {
  test.describe(`Desktop session target and focus contract (${touch ? "coarse" : "fine"})`, () => {
    test.use({ viewport: { width: 744, height: 1000 }, hasTouch: touch });

    for (const theme of ["dark", "light"] as const) {
      test(`keeps the selected focus accent and independent hit regions in ${theme}`, async ({
        page,
      }) => {
        await page.emulateMedia({ colorScheme: theme });
        const session = makeWorkingSession({
          id: `detail-target-${touch ? "touch" : "mouse"}-${theme}`,
          scheduledWake: {
            dueAt: new Date(Date.now() + 60_000).toISOString(),
            message: "Review fixture",
          },
        });
        await mockSessionDetail(page, session);
        await page.goto(`/sessions/${session.id}`);
        expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(touch);

        await selectSessionChat(page);
        await page.getByRole("tab", { name: "Chat", exact: true }).press("ArrowRight");
        const selected = page.getByRole("tab", { name: /^Widgets/ });
        await expect(selected).toBeFocused();
        await expect(selected).toHaveAttribute("aria-selected", "true");
        const accent = await selected.evaluate((element) => {
          const probe = document.createElement("span");
          probe.style.color = "var(--color-accent)";
          element.appendChild(probe);
          const color = getComputedStyle(probe).color;
          probe.remove();
          return color;
        });
        await expect(selected).toHaveCSS("outline-color", accent);
        await expect(selected).toHaveCSS("outline-style", "solid");
        await expect(selected).toHaveCSS("outline-width", "1px");

        const expectHitRegion = async (target: Locator) => {
          await expect(target).toBeVisible();
          expect(
            await target.evaluate(
              (element, minimum) => {
                const box = element.getBoundingClientRect();
                const radius = minimum / 2 - 0.5;
                return [-radius, 0, radius].every((x) =>
                  [-radius, 0, radius].every(
                    (y) =>
                      document
                        .elementFromPoint(box.x + box.width / 2 + x, box.y + box.height / 2 + y)
                        ?.closest("button") === element,
                  ),
                );
              },
              touch ? 40 : 24,
            ),
          ).toBe(true);
        };
        const agent = page.getByRole("button", { name: "Agent actions", exact: true });
        const desk = page.getByRole("button", { name: "Desk actions", exact: true });
        const colors = await agent.evaluate((element) => {
          const resolve = (token: string) => {
            const probe = document.createElement("span");
            probe.style.color = `var(${token})`;
            element.appendChild(probe);
            const color = getComputedStyle(probe).color;
            probe.remove();
            return color;
          };
          return {
            working: resolve("--color-status-working"),
            secondary: resolve("--color-text-secondary"),
          };
        });
        await expect(agent.locator("svg")).toHaveCSS("color", colors.working);
        const selectedTab = agent.locator("xpath=ancestor::*[@aria-current='page'][1]");
        await expect(selectedTab.locator("svg").first()).toHaveCSS("color", colors.secondary);
        await desk.hover();
        await expect(desk).toHaveCSS("color", accent);
        await expect(desk).toHaveCSS("border-top-color", accent);
        for (const target of [
          agent,
          desk,
          page.getByRole("button", { name: "Wake scheduled", exact: true }),
          ...(await page.getByRole("tab").all()),
        ]) {
          await expectHitRegion(target);
        }
        const fullscreen = page.getByRole("button", { name: "Open pane fullscreen" });
        await expectHitRegion(fullscreen);

        for (const target of [agent, desk]) {
          const box = await target.boundingBox();
          if (!box) throw new Error("Desktop menu target missing");
          await page.mouse.click(box.x - (touch ? 8 : 1), box.y + box.height / 2);
          const name = (await target.getAttribute("aria-label")) ?? "";
          const menu = page.getByRole("menu", { name });
          await expect(menu).toBeVisible();
          await expect
            .poll(async () => {
              const bounds = await menu.boundingBox();
              if (!bounds) return Number.POSITIVE_INFINITY;
              const anchor =
                name === "Agent actions"
                  ? await selectedTab.boundingBox()
                  : await target.boundingBox();
              if (!anchor) return Number.POSITIVE_INFINITY;
              const preferred =
                name === "Agent actions" ? anchor.x : anchor.x + anchor.width - bounds.width;
              const expected = Math.min(Math.max(8, preferred), 744 - bounds.width - 8);
              return Math.abs(bounds.x - expected);
            })
            .toBeLessThan(1);
          await page.keyboard.press("Escape");
          await expect(target).toBeFocused();
        }
        for (const pane of ["Widgets", "Chat", "Artifacts"]) {
          await page.getByRole("tab", { name: new RegExp(`^${pane}`) }).click();
          await fullscreen.click();
          const dialog = page.getByRole("dialog", { name: `${pane.toLowerCase()} ${session.id}` });
          const close = dialog.getByRole("button", { name: "Exit fullscreen", exact: true });
          await expectHitRegion(close);
          await expect(close).toHaveCSS("width", "32px");
          await expect(close).toHaveCSS("height", "32px");
          await expect(close).toHaveCSS("border-top-width", "1px");
          await expect(close.locator("svg")).toHaveCSS("width", "14px");
          await expect(close.locator("..")).toHaveCSS("padding-bottom", "8px");
          await close.press("Escape");
          await expect(fullscreen).toBeFocused();
        }
      });
    }
  });
}

test.describe("Desktop Close presentation", () => {
  test.use({ viewport: { width: 744, height: 1000 } });

  const closeColors = (target: Locator) =>
    target.evaluate((element) => {
      const resolve = (token: string) => {
        const probe = document.createElement("span");
        probe.style.color = `var(${token})`;
        element.appendChild(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      };
      return {
        secondary: resolve("--color-text-secondary"),
        primary: resolve("--color-text-primary"),
        ready: resolve("--color-status-ready"),
        error: resolve("--color-status-error"),
        working: resolve("--color-status-working"),
      };
    });

  for (const theme of ["dark", "light"] as const) {
    test(`uses primary ink for completed strip Close in ${theme}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: theme });
      const session = makeWorkingSession({
        id: `detail-completed-tone-${theme}`,
        state: "completed",
      });
      await mockSessionDetail(page, session);
      await mockSessionConversation(page, session.id, "waiting");
      await page.goto(`/sessions/${session.id}`);
      const close = page.getByRole("button", { name: "Close Session", exact: true });
      await expect(close).toBeVisible();
      const colors = await closeColors(close);
      await expect(close).toHaveCSS("color", colors.primary);
      await expect(close.getByText("Close Session", { exact: true })).toHaveCSS(
        "color",
        colors.primary,
      );
      await expect(close.locator("svg")).toHaveCSS("color", colors.primary);
      await expect(
        page.getByRole("button", { name: "Agent actions", exact: true }).locator("svg"),
      ).toHaveCSS("color", colors.ready);
    });

    test(`keeps Agent menu Close label secondary and icon ready in ${theme}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: theme });
      const session = makeWorkingSession({ id: `detail-menu-close-tone-${theme}` });
      await mockSessionDetail(page, session);
      await page.goto(`/sessions/${session.id}`);
      await page.getByRole("button", { name: "Agent actions", exact: true }).click();
      const close = page.getByRole("menuitem", { name: "Close Session", exact: true });
      const colors = await closeColors(close);
      await expect(close).toHaveCSS("color", colors.secondary);
      await expect(close.getByText("Close Session", { exact: true })).toHaveCSS(
        "color",
        colors.secondary,
      );
      await expect(close.locator("svg")).toHaveCSS("color", colors.ready);
    });

    test(`keeps Agent menu Kill label and filled glyph in error tone in ${theme}`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: theme });
      const session = makeWorkingSession({ id: `detail-menu-kill-tone-${theme}` });
      await mockSessionDetail(page, session);
      await page.goto(`/sessions/${session.id}`);
      const origin = page.getByRole("button", { name: "Agent actions", exact: true });
      await origin.click();
      const kill = page.getByRole("menuitem", { name: "Kill", exact: true });
      const colors = await closeColors(kill);
      await expect(kill).toHaveCSS("color", colors.error);
      await expect(kill.getByText("Kill", { exact: true })).toHaveCSS("color", colors.error);
      await expect(kill.locator("svg")).toHaveCSS("color", colors.error);
      await expect(kill.locator("svg")).toHaveCSS("fill", colors.error);
      const close = page.getByRole("menuitem", { name: "Close Session", exact: true });
      await expect(close).toHaveCSS("color", colors.secondary);
      await expect(close.locator("svg")).toHaveCSS("color", colors.ready);
      await expect(
        page.getByRole("menuitem", { name: "Logs", exact: true }).locator("svg"),
      ).toHaveCSS("color", colors.secondary);
      await expect(origin.locator("svg")).toHaveCSS("color", colors.working);
      await expect(
        origin.locator("xpath=ancestor::*[@aria-current='page'][1]").locator("svg").first(),
      ).toHaveCSS("color", colors.secondary);
    });
  }
});

test.describe("Desktop control contrast", () => {
  test.use({ viewport: { width: 744, height: 1000 } });

  for (const theme of ["light", "dark"] as const) {
    for (const width of [744, 1440]) {
      test(`Wake Message edges meet 3:1 at ${width} in ${theme}`, async ({ page }, testInfo) => {
        await page.setViewportSize({ width, height: 1000 });
        await page.emulateMedia({ colorScheme: theme });
        const session = makeWorkingSession({
          id: `detail-wake-contrast-${width}-${theme}`,
          intervalWake: {
            nextDueAt: new Date(Date.now() + 300_000).toISOString(),
            intervalMs: 300_000,
            message: "Interval fixture message",
          },
          scheduledWake: {
            dueAt: new Date(Date.now() + 600_000).toISOString(),
            message: "Scheduled fixture message",
          },
        });
        await mockSessionDetail(page, session);
        await page.goto(`/sessions/${session.id}`);
        await page.getByRole("button", { name: "2 wakes configured" }).click();
        for (const label of ["Interval wake message", "Wake message"]) {
          const field = page.getByRole("textbox", { name: label, exact: true });
          await expect(field).toBeEnabled();
          const sample = await controlContrastSample(field, "edge");
          expect(sample.state.borderWidth).toBe("1px");
          expect(sample.state.paddingLeft).toBe("8px");
          expect(sample.state.paddingTop).toBe("6px");
          expect(sample.state.box.height).toBeGreaterThanOrEqual(72);
          expect(sample.pixels.matchingInkPixels).toBe(1);
          expect(sample.pixels.ratios).toHaveLength(2);
          for (const ratio of sample.pixels.ratios) expect(ratio).toBeGreaterThanOrEqual(3);
          await testInfo.attach(`${label}-${width}-${theme}.png`, {
            body: sample.raster,
            contentType: "image/png",
          });
          await testInfo.attach(`${label}-${width}-${theme}.json`, {
            body: JSON.stringify({ state: sample.state, pixels: sample.pixels }),
            contentType: "application/json",
          });
        }
      });
    }

    test(`Spawn error dismiss meets 4.5:1 on its actual ${theme} ground`, async ({
      page,
    }, testInfo) => {
      await page.emulateMedia({ colorScheme: theme });
      const session = makeWorkingSession({
        id: `detail-dismiss-contrast-${theme}`,
        agent: "claude",
      });
      let calls = 0;
      await mockSessionDetail(page, session);
      await mockAgentModels(page, { claude: [{ id: "fixture-model", label: "Fixture model" }] });
      await mockSpawnDefaults(page);
      await page.route("**/api/spawn", async (route) => {
        calls += 1;
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({
            code: "account_cooldown",
            provider: "claude",
            error: "Fixture cooldown",
            cooldownUntil: null,
          }),
        });
      });
      await page.goto(`/sessions/${session.id}`);
      await clickSessionAction(page, "Add agent to desk");
      const dialog = page.getByRole("dialog", { name: "Desk agent", exact: true });
      const prompt = dialog.getByRole("textbox", { name: "Desk agent prompt" });
      await prompt.fill("Retain fixture draft");
      const submit = dialog.getByRole("button", { name: /^spawn$/i });
      await expect(submit).toBeEnabled();
      await submit.click();
      const dismiss = dialog.getByRole("button", { name: "Dismiss spawn error" });
      await expect(dismiss).toBeEnabled();
      for (const state of ["idle", "hover", "focus"] as const) {
        await page.mouse.move(1, 1);
        if (state === "hover") await dismiss.hover();
        if (state === "focus") await dismiss.focus();
        const sample = await controlContrastSample(dismiss, "ink");
        expect(sample.state.glyphColor).toBe(sample.state.tokenColor);
        expect(sample.state.box.width).toBe(24);
        expect(sample.state.box.height).toBe(24);
        expect(sample.pixels.matchingInkPixels).toBeGreaterThan(0);
        expect(sample.pixels.ratios[0]).toBeGreaterThanOrEqual(4.5);
        await testInfo.attach(`spawn-dismiss-${state}-${theme}.png`, {
          body: sample.raster,
          contentType: "image/png",
        });
        await testInfo.attach(`spawn-dismiss-${state}-${theme}.json`, {
          body: JSON.stringify({ state: sample.state, pixels: sample.pixels }),
          contentType: "application/json",
        });
      }
      await expect(prompt).toHaveValue("Retain fixture draft");
      expect(calls).toBe(1);
      await dismiss.click();
      await expect(dialog.getByRole("alert")).toBeHidden();
      await expect(dialog).toBeVisible();
      await expect(prompt).toHaveValue("Retain fixture draft");
      expect(calls).toBe(1);
    });
  }
});

// S6: Terminal modal from detail page
test.describe("S6: Terminal modal from detail page", () => {
  test("Terminal tab opens inline without a header, then expands the same terminal", async ({
    page,
  }) => {
    const session = makeWorkingSession({ id: "detail-s6-1" });
    await mockSessionDetail(page, session);

    await page.goto(`/sessions/${session.id}`);

    const terminalTab = page.getByRole("tab", { name: "Terminal", exact: true });

    await expect(page).not.toHaveURL(/terminal=/);
    await expect(terminalTab).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("direct-terminal-surface")).toBeVisible();
    await expect(page.getByTestId("direct-terminal-header")).toHaveCount(0);
    await page.getByRole("button", { name: "Open pane fullscreen" }).click();
    await expect(page).toHaveURL(new RegExp(`terminal=${session.id}`));
    const dialog = page.getByRole("dialog", { name: `Terminal ${session.id}`, exact: true });
    const header = dialog.getByTestId("direct-terminal-header");
    await expect(header).toBeVisible();
    await expect(header.getByRole("button", { name: "Close terminal", exact: true })).toBeFocused();
    await expect(dialog.getByRole("button", { name: "Exit fullscreen", exact: true })).toHaveCount(
      0,
    );

    await dialog.getByRole("button", { name: "Open arrow controls" }).click();
    const arrows = dialog.getByRole("menu", { name: "Arrow controls" });
    await expect(arrows).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(arrows).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`terminal=${session.id}`));
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(page).not.toHaveURL(/terminal=/);
    await expect(page.getByRole("button", { name: "Open pane fullscreen" })).toBeFocused();
  });

  test("terminal controls inset sideways for safe-area without extra vertical height", async ({
    page,
  }) => {
    const session = makeWorkingSession({ id: "detail-s6-safe" });
    await mockSessionDetail(page, session);
    await mockTerminalWebSocket(page);

    await page.goto(`/sessions/${session.id}?terminal=${session.id}`);

    const terminalDialog = page.getByRole("dialog", { name: new RegExp(`Terminal ${session.id}`) });
    await expect(terminalDialog).toBeVisible();

    const controls = terminalDialog.getByTestId("direct-terminal-controls");
    await expect(controls).toBeVisible();
    const padding = await controls.evaluate((el) => {
      const style = window.getComputedStyle(el);
      return {
        left: parseFloat(style.paddingLeft),
        right: parseFloat(style.paddingRight),
        top: parseFloat(style.paddingTop),
        bottom: parseFloat(style.paddingBottom),
      };
    });
    // Side padding resolves to the 0.5rem base (env insets are 0 in headless);
    // a dropped/invalid calc() would collapse this to 0.
    expect(padding.left).toBeGreaterThanOrEqual(8);
    expect(padding.right).toBeGreaterThanOrEqual(8);
    // Vertical padding stays at py-1.5 (6px) — the inset adds no top/bottom height.
    expect(padding.top).toBe(6);
    expect(padding.bottom).toBe(6);
  });

  test("mobile touch terminal modal has no outer padding or border and a 6px inner gutter", async ({
    browser,
  }) => {
    const context = await browser.newContext({ ...devices["iPhone 13"] });
    await installApiRouteGuardsOnContext(context);
    const page = await context.newPage();
    const session = makeWorkingSession({ id: "detail-s6-mobile" });

    try {
      await mockSessionDetail(page, session);
      await mockTerminalWebSocket(page);
      await page.goto(`/sessions/${session.id}?terminal=${session.id}`);

      const dialog = page.getByRole("dialog", { name: new RegExp(`Terminal ${session.id}`) });
      await expect(dialog).toBeVisible();
      expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);

      await expect(dialog).toHaveCSS("padding-left", "0px");
      await expect(dialog.getByRole("button", { name: "Back", exact: true })).toBeVisible();
      await expect(dialog).toHaveCSS("padding-bottom", "0px");
      await page.evaluate(() =>
        document.documentElement.style.setProperty("--safe-bottom", "18px"),
      );
      await expect(dialog).toHaveCSS("padding-bottom", "18px");
      const root = dialog.getByTestId("direct-terminal-header").locator("..");
      await expect(root).toHaveCSS("border-left-width", "0px");
      await expect(dialog.getByTestId("direct-terminal-surface")).toHaveCSS("padding-left", "6px");
      await expect(dialog.getByTestId("direct-terminal-surface")).toHaveCSS("padding-right", "6px");

      const screen = dialog.locator(".xterm-screen");
      await expect(screen).toBeVisible();
      const rootBox = await root.boundingBox();
      const screenBox = await screen.boundingBox();
      expect(rootBox).not.toBeNull();
      expect(screenBox).not.toBeNull();
      if (!rootBox || !screenBox) throw new Error("Terminal bounds missing");
      // Text sits 6px inside the edge; the reclaimed scrollbar width leaves a 4-14px right gap.
      expect(screenBox.x).toBeCloseTo(6, 0);
      const rightGap = rootBox.x + rootBox.width - (screenBox.x + screenBox.width);
      expect(rightGap).toBeGreaterThanOrEqual(4);
      expect(rightGap).toBeLessThan(14);
    } finally {
      await context.close();
    }
  });

  test("desktop fullscreen terminal fills the viewport and keeps its internal gutter", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const session = makeWorkingSession({ id: "detail-s6-desktop" });
    await mockSessionDetail(page, session);
    await mockTerminalWebSocket(page);
    await page.goto(`/sessions/${session.id}?terminal=${session.id}`);

    const dialog = page.getByRole("dialog", { name: new RegExp(`Terminal ${session.id}`) });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveCSS("padding", "0px");
    const header = dialog.getByTestId("direct-terminal-header");
    const terminal = header.locator("..");
    await expect(terminal).toHaveCSS("border-left-width", "1px");
    await expect
      .poll(() => terminal.boundingBox())
      .toEqual({ x: 0, y: 0, width: 1280, height: 800 });
    await expect(dialog).toHaveCSS(
      "background-color",
      await terminal.evaluate((node) => getComputedStyle(node).backgroundColor),
    );
    const close = dialog.getByRole("button", { name: "Close terminal", exact: true });
    await expect(close).toHaveCSS("width", "32px");
    await expect(close).toHaveCSS("height", "32px");
    await expect(close).toHaveCSS("border-top-width", "1px");
    await expect(close.locator("svg")).toHaveCSS("width", "14px");
    await expect(header).toHaveCSS("padding-bottom", "8px");
    await expect(close).toBeFocused();
    await expect(dialog.getByTestId("direct-terminal-surface")).toHaveCSS("padding-left", "6px");
  });

  test("terminal header keeps the sidecar suffix in its title line", async ({ page }) => {
    const session = makeWorkingSession({
      id: "detail-s6-title",
      slots: { title: "Header title from slot", links: [] },
      sidecars: [{ name: "isolated-ui", alive: true }],
    });
    await mockSessionDetail(page, session);
    await mockTerminalWebSocket(page);

    await page.goto(`/sessions/${session.id}?terminal=${session.id}--isolated-ui`);

    const terminalDialog = page.getByRole("dialog", { name: new RegExp(`Terminal ${session.id}`) });
    await expect(terminalDialog).toBeVisible();
    await expect(terminalDialog.getByText("Header title from slot • isolated-ui")).toBeVisible();
    await expect(terminalDialog.getByTestId("direct-terminal-header-status-dot")).toHaveAttribute(
      "data-ws-status",
      "connected",
    );
  });

  test("terminal header clamps long title to two CSS lines", async ({ page }) => {
    const title =
      "Terminal header title uses available space and clamps to two lines without clipping controls when the session title is very long";
    const session = makeWorkingSession({
      id: "detail-s6-wrap",
      project: "Terminal header project name uses available space and wraps without clipping",
      slots: { title, links: [] },
      sidecars: [{ name: "isolated-ui", alive: true }],
    });
    await mockSessionDetail(page, session);
    await mockTerminalWebSocket(page);

    const overlaps = (
      a: { x: number; y: number; width: number; height: number },
      b: { x: number; y: number; width: number; height: number },
    ) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

    for (const viewport of [
      { width: 1280, height: 900 },
      { width: 320, height: 844 },
    ]) {
      await page.setViewportSize(viewport);
      await page.goto(`/sessions/${session.id}?terminal=${session.id}--isolated-ui`);

      const terminalDialog = page.getByRole("dialog", {
        name: new RegExp(`Terminal ${session.id}`),
      });
      await expect(terminalDialog).toBeVisible();

      const header = terminalDialog.locator('[data-testid="direct-terminal-header"]');
      const titleText = header.getByTestId("direct-terminal-header-title");
      const statusDot = header.getByTestId("direct-terminal-header-status-dot");
      const closeButton = terminalDialog.getByRole("button", { name: /close terminal/i });
      const controls = terminalDialog.getByTestId("direct-terminal-controls");

      await expect(titleText).toContainText("isolated-ui");
      await expect(statusDot).toHaveAttribute("data-ws-status", "connected");
      await expect(controls).toBeVisible();

      const titleClamp = await titleText.evaluate((element) => {
        const styles = window.getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return {
          height: rect.height,
          lineClamp: styles.getPropertyValue("-webkit-line-clamp"),
          lineHeight: Number.parseFloat(styles.lineHeight),
          overflow: styles.overflow,
        };
      });
      expect(titleClamp.lineClamp).toBe("2");
      expect(titleClamp.overflow).toBe("hidden");
      expect(titleClamp.height).toBeLessThanOrEqual(titleClamp.lineHeight * 2 + 1);

      const [titleBox, statusBox, closeBox] = await Promise.all([
        titleText.boundingBox(),
        statusDot.boundingBox(),
        closeButton.boundingBox(),
      ]);

      if (!titleBox || !statusBox || !closeBox) {
        throw new Error("Expected terminal header text and controls to have bounding boxes");
      }

      expect(overlaps(titleBox, statusBox)).toBe(false);
      expect(overlaps(titleBox, closeBox)).toBe(false);
      if (viewport.width >= 640) {
        const titleCenterY = titleBox.y + titleBox.height / 2;
        const statusCenterY = statusBox.y + statusBox.height / 2;
        const closeCenterY = closeBox.y + closeBox.height / 2;
        expect(Math.abs(titleCenterY - statusCenterY)).toBeLessThanOrEqual(1);
        expect(Math.abs(titleCenterY - closeCenterY)).toBeLessThanOrEqual(1);
      }

      const headerMetrics = await header.evaluate((element) => {
        const headerElement = element as HTMLDivElement;
        return {
          clientWidth: headerElement.clientWidth,
          scrollWidth: headerElement.scrollWidth,
        };
      });
      expect(headerMetrics.scrollWidth).toBeLessThanOrEqual(headerMetrics.clientWidth + 1);

      const overflowMetrics = await controls.evaluate((controlsElement) => {
        const dialog = controlsElement.closest('[role="dialog"]');
        if (!dialog) throw new Error("Expected terminal dialog");

        return {
          bodyScrollWidth: document.body.scrollWidth,
          controlsClientWidth: controlsElement.clientWidth,
          controlsScrollWidth: controlsElement.scrollWidth,
          dialogClientWidth: dialog.clientWidth,
          dialogScrollWidth: dialog.scrollWidth,
          documentScrollWidth: document.documentElement.scrollWidth,
          viewportWidth: window.innerWidth,
        };
      });
      expect(overflowMetrics.documentScrollWidth).toBeLessThanOrEqual(
        overflowMetrics.viewportWidth,
      );
      expect(overflowMetrics.bodyScrollWidth).toBeLessThanOrEqual(overflowMetrics.viewportWidth);
      expect(overflowMetrics.dialogScrollWidth).toBeLessThanOrEqual(
        overflowMetrics.dialogClientWidth,
      );
      expect(overflowMetrics.controlsScrollWidth).toBeLessThanOrEqual(
        overflowMetrics.controlsClientWidth,
      );
    }
  });

  test("URL gets terminal=<id> when terminal opened, removed when closed", async ({ page }) => {
    const session = makeWorkingSession({ id: "detail-s6-2" });
    await mockSessionDetail(page, session);

    await page.goto(`/sessions/${session.id}`);
    await page.getByRole("tab", { name: "Terminal", exact: true }).click();
    await page.getByRole("button", { name: "Open pane fullscreen" }).click();
    await expect(page).toHaveURL(new RegExp(`terminal=${session.id}`));

    const closeBtn = page.getByRole("button", { name: "Close terminal", exact: true });
    await expect(closeBtn).toBeVisible({ timeout: 8000 });
    await closeBtn.click();

    // URL should no longer contain terminal param
    await expect(page).not.toHaveURL(new RegExp(`terminal=`));
    await expect(page.getByRole("button", { name: "Open pane fullscreen" })).toBeFocused();
  });

  test("opening terminal sets body overflow hidden to block page scroll", async ({ page }) => {
    const session = makeWorkingSession({ id: "detail-s6-3" });
    await mockSessionDetail(page, session);
    await page.goto(`/sessions/${session.id}`);

    await page.getByRole("tab", { name: "Terminal", exact: true }).click();
    await page.getByRole("button", { name: "Open pane fullscreen" }).click();
    await expect(page).toHaveURL(new RegExp(`terminal=`));

    const overflow = await page.evaluate(() => document.body.style.overflow);
    expect(overflow).toBe("hidden");

    await page.getByRole("button", { name: "Close terminal", exact: true }).click();
    const overflowRestored = await page.evaluate(() => document.body.style.overflow);
    expect(overflowRestored).not.toBe("hidden");
  });

  test("recording state shows edit, queue, and send buttons; edit opens modal", async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.addInitScript(() => {
      class TestMediaRecorder {
        mimeType = "audio/webm";
        state = "inactive";
        private listeners = new Map<string, Array<(event?: unknown) => void>>();

        addEventListener(type: string, listener: (event?: unknown) => void) {
          this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
        }

        start() {
          this.state = "recording";
        }

        stop() {
          this.state = "inactive";
          const blob = new Blob(["voice-audio"], { type: this.mimeType });
          this.emit("dataavailable", blob);
          this.emit("stop");
        }

        private emit(type: string, data?: Blob) {
          for (const listener of this.listeners.get(type) ?? []) {
            listener(data ? { data } : undefined);
          }
        }
      }

      Object.defineProperty(window, "MediaRecorder", {
        configurable: true,
        writable: true,
        value: TestMediaRecorder,
      });
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: {
          getUserMedia: async () => ({
            getTracks: () => [{ stop() {} }],
          }),
        },
      });
    });

    const session = makeWorkingSession({ id: "detail-s6-voice-rec" });
    await mockSessionDetail(page, session);
    await mockTerminalWebSocket(page);
    await mockVoiceStatus(page);
    await mockVoiceTranscribe(page, "stop button transcript");

    await page.goto(`/sessions/${session.id}`);
    await page.getByRole("tab", { name: "Terminal", exact: true }).click();
    await page.getByRole("button", { name: "Open pane fullscreen" }).click();
    await expect(page.getByTestId("direct-terminal-header-status-dot")).toHaveAttribute(
      "data-ws-status",
      "connected",
    );

    const terminalDialog = page.getByRole("dialog", { name: /terminal/i });

    // Idle: only mic in terminal control bar.
    await expect(
      terminalDialog.getByRole("button", { name: /start voice recording/i }),
    ).toBeVisible();
    await expect(
      terminalDialog.getByRole("button", { name: /edit voice transcript/i }),
    ).toHaveCount(0);
    await expect(terminalDialog.getByRole("button", { name: /stop and send voice/i })).toHaveCount(
      0,
    );

    await terminalDialog.getByRole("button", { name: /start voice recording/i }).click();

    // Recording: footer mic slot becomes stop/send; edit/queue/cancel actions stack above it.
    const pencil = terminalDialog.getByRole("button", { name: /edit voice transcript/i });
    const queue = terminalDialog.getByRole("button", { name: /send voice to queue/i });
    const stop = terminalDialog.getByRole("button", { name: /stop and send voice/i });
    const cancel = terminalDialog.getByRole("button", { name: /cancel voice recording/i });
    await expect(pencil).toBeVisible();
    await expect(queue).toBeVisible();
    await expect(stop).toBeVisible();
    await expect(cancel).toBeVisible();
    await expect(queue).toHaveCSS("background-color", "rgb(13, 13, 14)");
    await expect(terminalDialog.getByRole("button", { name: /stop voice recording/i })).toHaveCount(
      0,
    );

    // Pencil click → opens modal (edit flow).
    await pencil.click();
    await expect(page.getByRole("dialog", { name: /confirm voice input/i })).toBeVisible();
  });

  test("pasted terminal image opens confirmation modal and sends an attachment", async ({
    page,
  }) => {
    const session = makeWorkingSession({ id: "detail-s6-image-paste" });
    let sendPayload: unknown = null;
    await mockSessionDetail(page, session);
    await mockTerminalWebSocket(page);
    await page.route(`**/api/sessions/${session.id}/send`, async (route) => {
      sendPayload = route.request().postDataJSON();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true }),
      });
    });

    await page.goto(`/sessions/${session.id}`);
    await page.getByRole("tab", { name: "Terminal", exact: true }).click();
    await expect(page.getByTestId("direct-terminal-surface")).toHaveAttribute(
      "data-ws-status",
      "connected",
    );

    await page.locator('[data-testid="direct-terminal-surface"]').evaluate((surface) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(["PNG"], "terminal-paste.png", { type: "image/png" }));
      surface.dispatchEvent(
        new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: dataTransfer,
        }),
      );
    });

    const modal = page.getByRole("dialog", { name: /confirm voice input/i });
    await expect(modal.getByRole("img", { name: "terminal-paste.png" })).toBeVisible();
    await expect(modal.getByRole("button", { name: /add to queue/i })).toBeVisible();
    await modal.getByRole("button", { name: /insert/i }).click();

    await expect
      .poll(() => sendPayload)
      .toMatchObject({
        attachments: [{ name: "terminal-paste.png" }],
        interrupt: true,
        message: "",
        queue: false,
      });
  });

  for (const conflict of ["quota", "consent"] as const) {
    test(`direct-terminal Queue shows the ${conflict} conflict`, async ({ page }) => {
      const session = makeWorkingSession({ id: `detail-s6-${conflict}` });
      const consentError = "Answer the pending interface consent before queueing a message.";
      let submitted: unknown;
      await mockSessionDetail(page, session);
      await mockTerminalWebSocket(page);
      await page.route("**/api/runtime/terminal**", (route) => {
        void route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ directTerminalPort: 14801 }),
        });
      });
      await page.route(`**/api/sessions/${session.id}/send`, async (route) => {
        submitted = route.request().postDataJSON();
        await route.fulfill({
          status: 409,
          json:
            conflict === "quota"
              ? {
                  code: "session_rate_limited",
                  error: `Session ${session.id} is rate limited`,
                  sessionId: session.id,
                  resetAt: null,
                }
              : { error: consentError },
        });
      });

      await page.goto(`/sessions/${session.id}`);
      await page.getByRole("tab", { name: "Terminal", exact: true }).click();
      await expect(page.getByTestId("direct-terminal-surface")).toHaveAttribute(
        "data-ws-status",
        "connected",
      );

      await page.locator('[data-testid="direct-terminal-surface"]').evaluate((surface) => {
        const dataTransfer = new DataTransfer();
        dataTransfer.items.add(new File(["PNG"], "terminal-paste.png", { type: "image/png" }));
        surface.dispatchEvent(
          new ClipboardEvent("paste", {
            bubbles: true,
            cancelable: true,
            clipboardData: dataTransfer,
          }),
        );
      });

      const modal = page.getByRole("dialog", { name: /confirm voice input/i });
      await expect(modal.getByRole("img", { name: "terminal-paste.png" })).toBeVisible();
      await modal.getByRole("button", { name: /add to queue/i }).click();
      const quotaToast = page
        .getByRole("alert")
        .filter({ hasText: "this session is currently rate limited" });
      if (conflict === "quota") {
        await expect(quotaToast).toBeVisible();
      } else {
        await expect(modal.getByText(consentError)).toBeVisible();
        await expect(page.getByText(consentError)).toHaveCount(1);
        await expect(quotaToast).toHaveCount(0);
        await expect(modal.getByRole("img", { name: "terminal-paste.png" })).toBeVisible();
      }
      expect(submitted).toMatchObject({
        queue: true,
        attachments: [{ name: "terminal-paste.png" }],
      });
    });
  }

  test("returning to a visible tab does not reconnect an already-open terminal websocket", async ({
    page,
  }) => {
    const session = makeWorkingSession({ id: "detail-s6-4" });
    await mockSessionDetail(page, session);
    await mockTerminalWebSocket(page);

    await page.goto(`/sessions/${session.id}`);
    await page.getByRole("tab", { name: "Terminal", exact: true }).click();
    await expect(page.getByTestId("direct-terminal-surface")).toHaveAttribute(
      "data-ws-status",
      "connected",
    );
    await expect.poll(async () => getTerminalSocketCount(page)).toBe(1);

    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "hidden",
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });

    await page.waitForTimeout(1_100);

    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });

    await expect.poll(async () => getTerminalSocketCount(page)).toBe(1);
  });
});

// S7: Display state preserves terminal states over claude JSONL "working"
test.describe("S7: Display state override", () => {
  test("errored session shows error, not working, even when conversation reports working", async ({
    page,
  }) => {
    const session = makeWorkingSession({
      id: "detail-s7-1",
      status: "errored",
      state: "error",
      runtimeAlive: false,
      error: "Failed to fast-forward local branch",
    });
    await mockSessionDetail(page, session);
    await mockSessionConversation(page, session.id, "working");
    await page.goto(`/sessions/${session.id}`);

    const status = sessionStatus(page);
    await expect(status).toContainText("error");
    await expect(status).not.toContainText("working");
  });

  test("completed session shows closed label, not working", async ({ page }) => {
    const session = makeCompletedSession({ id: "detail-s7-2" });
    await mockSessionDetail(page, session);
    await mockSessionConversation(page, session.id, "working");
    await page.goto(`/sessions/${session.id}`);

    const header = page.locator("header").first();
    await expect(header.getByText("closed", { exact: true }).first()).toBeVisible();
    await expect(header.getByText("working", { exact: true })).toHaveCount(0);
  });

  test("working session still shows working when conversation reports working", async ({
    page,
  }) => {
    const session = makeWorkingSession({ id: "detail-s7-3" });
    await mockSessionDetail(page, session);
    await mockSessionConversation(page, session.id, "working");
    await page.goto(`/sessions/${session.id}`);

    const header = page.locator("header").first();
    await expect(header.getByText("working", { exact: true }).first()).toBeVisible();
  });
});
