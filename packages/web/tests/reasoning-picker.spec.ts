import {
  test,
  expect,
  type Page,
  makeWorkingSession,
  makeCompletedSession,
  mockSessions,
} from "./fixtures.js";
import type { AgentName } from "../src/lib/agents.js";
import { SESSION_PHONE_QUERY } from "../src/hooks/useMediaQuery.js";
import type { ProviderReasoningEffort } from "../src/lib/types.js";
import {
  chooseSpawnAgent,
  chooseSpawnProject,
  closeSpawnPanel,
  openSpawnModelMenu,
} from "./fixtures/spawn-controls.js";

type Surface = "Spawn" | "Respawn" | "Desk spawn" | "Handoff";
const surfaces: Surface[] = ["Spawn", "Respawn", "Desk spawn", "Handoff"];
const agents: AgentName[] = ["claude", "codex", "cursor", "opencode"];
const levels: ProviderReasoningEffort[] = ["low", "medium", "high"];
const projects = [
  {
    id: "reasoning-project",
    name: "Reasoning project",
    configured: true,
    prefix: "reasoning",
    path: "/tmp/reasoning-project",
  },
  {
    id: "other-project",
    name: "Other project",
    configured: true,
    prefix: "other",
    path: "/tmp/other-project",
  },
];

function modelId(agent: AgentName) {
  return agent === "opencode" ? "provider/reasoning-model" : "reasoning-model";
}

async function catalog(page: Page, available: ProviderReasoningEffort[] = levels) {
  await page.route(/\/api\/models(\?.*)?$/, async (route) => {
    const agent = new URL(route.request().url()).searchParams.get("agent") as AgentName;
    await route.fulfill({
      json: {
        agent,
        defaultReasoningEfforts: available,
        models: [
          {
            id: modelId(agent),
            label: "Reasoning model",
            isDefault: true,
            reasoningEfforts: available,
          },
          { id: "unsupported-model", label: "Unsupported model", reasoningEfforts: [] },
        ],
      },
    });
  });
}

function surfaceControls(page: Page, surface: Surface, phone: boolean) {
  const agent =
    surface === "Spawn"
      ? "Spawn agent"
      : surface === "Desk spawn" && phone
        ? "Agent"
        : `${surface} agent`;
  const title =
    surface === "Spawn"
      ? "Spawn Session"
      : surface === "Desk spawn"
        ? phone
          ? "Spawn agent"
          : "Desk agent"
        : surface;
  const dialog = page.getByRole("dialog", { name: title, exact: true });
  const busyLabel =
    surface === "Handoff"
      ? "Handing off session"
      : surface === "Respawn"
        ? "Respawning session"
        : surface === "Desk spawn"
          ? phone
            ? "Spawning agent"
            : "Spawning desk agent"
          : "Spawning session";
  return {
    agent,
    dialog,
    trigger: dialog.getByRole("button", { name: agent, exact: true }),
    submit: dialog.getByRole("button", {
      name: surface === "Desk spawn" ? "Spawn" : surface,
      exact: true,
    }),
    busy: dialog.getByRole("button", { name: busyLabel, exact: true }),
  };
}

async function openReasoning(page: Page, surface: Surface) {
  const phone = await page.evaluate((query) => matchMedia(query).matches, SESSION_PHONE_QUERY);
  const controls = surfaceControls(page, surface, phone);
  const name = phone && surface === "Desk spawn" ? "Agent reasoning" : `${surface} reasoning`;
  if (surface === "Handoff") {
    return {
      ...controls,
      panel: null,
      field: controls.dialog.getByRole("combobox", { name, exact: true }),
    };
  }
  const panel = await openSpawnModelMenu(page, controls.agent);
  return { ...controls, panel, field: panel.getByRole("radiogroup", { name, exact: true }) };
}

type Picker = Awaited<ReturnType<typeof openReasoning>>;

const effortLabel = { default: "Default", low: "low", medium: "Med", high: "high" } as const;
type TestedEffort = keyof typeof effortLabel;

async function chooseEffort(picker: Picker, effort: TestedEffort) {
  if (picker.panel) {
    await picker.field.getByText(effortLabel[effort], { exact: true }).click();
  } else {
    await picker.field.selectOption(effort);
  }
}

async function expectEffort(picker: Picker, effort: TestedEffort) {
  if (picker.panel) {
    await expect(
      picker.field.getByRole("radio", { name: effortLabel[effort], exact: true }),
    ).toBeChecked();
  } else {
    await expect(picker.field).toHaveValue(effort);
  }
}

async function expectChoices(picker: Picker, visible: TestedEffort[]) {
  if (picker.panel) {
    const radios = picker.field.getByRole("radio");
    await expect(radios).toHaveCount(visible.length);
    for (const [index, effort] of visible.entries()) {
      await expect(radios.nth(index)).toHaveAccessibleName(effortLabel[effort]);
    }
  } else {
    const labels = { default: /Reasoning · Default/, low: "Low", medium: "Medium", high: "High" };
    await expect(picker.field.locator("option")).toHaveText(
      visible.map((effort) =>
        effort === "default" ? labels.default : `Reasoning · ${labels[effort]}`,
      ),
    );
  }
}

async function expectProjectEffort(picker: Picker, effort: "high" | "low") {
  const project = new RegExp(`project: ${effort}`, "i");
  if (picker.panel) {
    await expect(picker.field.getByText("Default", { exact: true })).toHaveAttribute(
      "title",
      project,
    );
  } else {
    await expect(picker.field.locator("option").first()).toHaveText(project);
  }
}

async function expectUnavailable(picker: Picker, reason: "unavailable" | "unsupported" | "model") {
  if (picker.panel) {
    const messages = {
      unavailable: "Capabilities unavailable",
      unsupported: "No reasoning levels",
      model: "Pick a model first",
    };
    await expect(picker.panel.getByText(messages[reason], { exact: true })).toBeVisible();
    await expect(picker.field).toHaveCount(0);
  } else {
    const messages = {
      unavailable: "Reasoning · Unavailable",
      unsupported: "Reasoning · Not supported",
      model: "Reasoning · Pick a model",
    };
    await expect(picker.field).toBeDisabled();
    await expect(picker.field.locator("option")).toHaveText(messages[reason]);
  }
}

async function pickModel(page: Page, picker: Picker, name: RegExp) {
  if (picker.panel) {
    const model = picker.panel
      .getByRole("menu", { name: "Model", exact: true })
      .getByRole("menuitemradio", { name });
    await model.click();
    await expect(model).toBeChecked();
  } else {
    await picker.dialog.getByRole("button", { name: "Handoff model", exact: true }).click();
    await page.getByRole("menuitem", { name }).click();
  }
}

function endpointFor(surface: Surface) {
  if (surface === "Respawn") return "/api/sessions/reasoning-source/respawn";
  if (surface === "Handoff") return "/api/sessions/reasoning-source/handoff";
  return "/api/spawn";
}

async function clickSubmit(page: Page, picker: Picker) {
  if (picker.panel && (await picker.panel.isVisible())) await closeSpawnPanel(page, picker.panel);
  await expect(picker.submit).toBeEnabled();
  await picker.submit.click();
}

async function open(
  page: Page,
  surface: Surface,
  agent: AgentName = "claude",
  current?: ProviderReasoningEffort,
  capabilityError = false,
  chooseHandoffTarget = true,
) {
  const session = (surface === "Respawn" ? makeCompletedSession : makeWorkingSession)({
    id: "reasoning-source",
    project: "reasoning-project",
    agent,
    model: modelId(agent),
    reasoningEffort: current,
  });
  await mockSessions(page, [session], projects);
  await page.route("**/api/sessions/reasoning-source", (route) => route.fulfill({ json: session }));
  await catalog(page);
  if (capabilityError) {
    await page.route(/\/api\/models(\?.*)?$/, (route) =>
      route.fulfill({
        json: {
          agent,
          defaultReasoningEfforts: [],
          reasoningError: "Capabilities unavailable",
          models: [
            { id: modelId(agent), label: "Reasoning model", isDefault: true },
            { id: "other-model", label: "Other model" },
          ],
        },
      }),
    );
  }
  await page.route(/\/api\/projects\/[^/]+\/spawn-defaults(\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        model: modelId(agent),
        worktree: true,
        reasoningEffort: route.request().url().includes("other-project") ? "low" : "high",
      },
    }),
  );
  if (surface === "Spawn")
    await page.route("**/api/preflight", (route) => route.fulfill({ json: { branch: null } }));
  await page.goto(surface === "Spawn" ? "/" : "/sessions/reasoning-source");
  const opener = surface === "Spawn" ? /^spawn session$/i : /^handoff to another agent$/i;
  const phone = await page.evaluate((query) => matchMedia(query).matches, SESSION_PHONE_QUERY);
  if (surface === "Desk spawn") {
    await page.getByRole("button", { name: phone ? "Task actions" : "Desk actions" }).click();
    await page
      .getByRole("menuitem", { name: phone ? "Add agent" : "Spawn agent", exact: true })
      .click();
  } else if (surface === "Respawn") {
    await page.getByRole("button", { name: "Edit and respawn", exact: true }).click();
  } else if (surface === "Handoff") {
    await page.getByRole("button", { name: "Agent actions" }).click();
    await page.getByRole("menuitem", { name: opener }).click();
  } else {
    await page.getByRole("button", { name: opener }).click();
  }
  if (surface === "Spawn") {
    await chooseSpawnProject(page, "Reasoning project");
    const panel = await chooseSpawnAgent(page, agent);
    await closeSpawnPanel(page, panel);
    await page.getByRole("textbox", { name: "Prompt...", exact: true }).fill("Verify reasoning");
  } else if (surface === "Desk spawn") {
    const panel = await chooseSpawnAgent(page, agent, phone ? "Agent" : "Desk spawn agent");
    await closeSpawnPanel(page, panel);
    await page
      .getByRole("textbox", { name: phone ? "Agent prompt" : "Desk agent prompt" })
      .fill("Verify reasoning");
  } else if (surface === "Handoff" && chooseHandoffTarget) {
    await page.getByRole("combobox", { name: "Handoff agent" }).selectOption(agent);
  }
  return openReasoning(page, surface);
}

async function submit(page: Page, surface: Surface, picker: Picker) {
  const endpoint = endpointFor(surface);
  // Keep the form visible on a controlled failure; this test inspects browser
  // intent only. Proxy and native execution are verified by separate gates.
  await page.route(`**${endpoint}`, (route) =>
    route.fulfill({ status: 400, json: { error: "Captured browser request" } }),
  );
  const request = page.waitForRequest(
    (candidate) => new URL(candidate.url()).pathname === endpoint && candidate.method() === "POST",
  );
  await clickSubmit(page, picker);
  return (await request).postDataJSON() as Record<string, unknown>;
}

test.describe("Reasoning selector browser intent", () => {
  test("Handoff: initial different-agent target inherits Default without source carry", async ({
    page,
  }) => {
    const picker = await open(page, "Handoff", "claude", "medium", false, false);
    await expect(page.getByRole("combobox", { name: "Handoff agent" })).toHaveValue("codex");
    await expectEffort(picker, "default");
    expect(await submit(page, "Handoff", picker)).not.toHaveProperty("reasoningEffort");
  });
  for (const surface of surfaces) {
    test(`${surface}: success freezes reasoning until composer closes`, async ({ page }) => {
      const picker = await open(page, surface);
      await chooseEffort(picker, "high");
      await expectEffort(picker, "high");
      const endpoint = endpointFor(surface);
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route(`**${endpoint}`, async (route) => {
        await held;
        await route.fulfill({
          status: 201,
          json: makeWorkingSession({
            id: "reasoning-source",
            project: "reasoning-project",
            agent: "claude",
            model: modelId("claude"),
            reasoningEffort: "high",
          }),
        });
      });
      const requested = page.waitForRequest(
        (request) => new URL(request.url()).pathname === endpoint && request.method() === "POST",
      );
      await clickSubmit(page, picker);
      expect((await requested).postDataJSON().reasoningEffort).toBe("high");
      await expect(picker.busy).toBeDisabled();
      await expect(picker.busy).toHaveAttribute("aria-busy", "true");
      if (picker.panel) {
        await expect(picker.trigger).toBeDisabled();
        await expect(picker.trigger).toContainText("· high");
      } else {
        await expect(picker.field).toBeDisabled();
        await expectEffort(picker, "high");
      }
      release();
      await expect(picker.dialog).toBeHidden();
    });
    test(`${surface}: pending submission freezes reasoning and failure restores it`, async ({
      page,
    }) => {
      const picker = await open(page, surface);
      await chooseEffort(picker, "high");
      await expectEffort(picker, "high");
      const endpoint = endpointFor(surface);
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route(`**${endpoint}`, async (route) => {
        await held;
        await route.fulfill({ status: 400, json: { error: "Test request failed" } });
      });
      const requested = page.waitForRequest(
        (request) => new URL(request.url()).pathname === endpoint && request.method() === "POST",
      );
      await clickSubmit(page, picker);
      expect((await requested).postDataJSON().reasoningEffort).toBe("high");
      await expect(picker.busy).toBeDisabled();
      await expect(picker.busy).toHaveAttribute("aria-busy", "true");
      if (picker.panel) {
        await expect(picker.trigger).toBeDisabled();
        await expect(picker.trigger).toContainText("· high");
      } else {
        await expect(picker.field).toBeDisabled();
        await expectEffort(picker, "high");
      }
      release();
      if (picker.panel) {
        await expect(picker.trigger).toBeEnabled();
        await expectEffort(await openReasoning(page, surface), "high");
      } else {
        await expect(picker.field).toBeEnabled();
        await expectEffort(picker, "high");
      }
    });
  }
  for (const surface of surfaces) {
    for (const agent of agents) {
      test(`${surface} ${agent}: advertised levels and explicit request`, async ({ page }) => {
        const picker = await open(page, surface, agent);
        await expectChoices(picker, ["default", "low", "medium", "high"]);
        await chooseEffort(picker, "medium");
        const payload = await submit(page, surface, picker);
        expect(payload).toMatchObject({
          model: modelId(agent),
          reasoningEffort: "medium",
        });
        if (surface === "Respawn") expect(payload).not.toHaveProperty("agent");
        else expect(payload).toHaveProperty("agent", agent);
      });
    }
    test(`${surface}: ${surface === "Handoff" ? "source-agent Default clears override" : "live project Default stays omitted"}`, async ({
      page,
    }) => {
      const picker = await open(page, surface);
      await expectEffort(picker, "default");
      await expectProjectEffort(picker, "high");
      const body = await submit(page, surface, picker);
      if (surface === "Handoff") expect(body.reasoningEffort).toBeNull();
      else expect(body).not.toHaveProperty("reasoningEffort");
    });
  }

  for (const surface of ["Respawn", "Handoff"] as const) {
    test(`${surface}: ${surface === "Handoff" ? "source agent selection clears former override" : "untouched current is omitted"}`, async ({
      page,
    }) => {
      const picker = await open(page, surface, "claude", "medium");
      if (surface === "Handoff") {
        await expectEffort(picker, "default");
        await expect(picker.field.locator("option").filter({ hasText: /current/ })).toHaveCount(0);
        expect(await submit(page, surface, picker)).toHaveProperty("reasoningEffort", null);
      } else {
        await expectEffort(picker, "medium");
        expect(await submit(page, surface, picker)).not.toHaveProperty("reasoningEffort");
      }
    });
    test(`${surface}: Default deliberately clears current`, async ({ page }) => {
      const picker = await open(page, surface, "claude", "medium");
      await chooseEffort(picker, "default");
      expect(await submit(page, surface, picker)).toHaveProperty("reasoningEffort", null);
    });
    test(`${surface}: cross-agent drops carry`, async ({ page }) => {
      const picker = await open(page, surface, "claude", "medium");
      if (picker.panel) {
        await chooseSpawnAgent(page, "codex", picker.agent);
        await expect(
          picker.field.getByRole("radio", { name: "Med", exact: true }),
        ).not.toBeChecked();
      } else {
        await page.getByRole("combobox", { name: "Handoff agent" }).selectOption("codex");
        await expect(picker.field.locator("option").filter({ hasText: /current/ })).toHaveCount(0);
      }
      await expectEffort(picker, "default");
      expect(await submit(page, surface, picker)).not.toHaveProperty("reasoningEffort");
    });
    test(`${surface}: ${surface === "Handoff" ? "source agent Default remains usable on capability error" : "unchanged current survives unavailable capabilities"}`, async ({
      page,
    }) => {
      const picker = await open(page, surface, "claude", "medium", true);
      await expectUnavailable(picker, "unavailable");
      const body = await submit(page, surface, picker);
      if (surface === "Handoff") expect(body.reasoningEffort).toBeNull();
      else expect(body).not.toHaveProperty("reasoningEffort");
    });
    test(`${surface}: ${surface === "Handoff" ? "cleared Default permits changed model on capability error" : "changed current model blocks unavailable capabilities"}`, async ({
      page,
    }) => {
      const picker = await open(page, surface, "claude", "medium", true);
      await pickModel(page, picker, /Other model/);
      if (picker.panel) await closeSpawnPanel(page, picker.panel);
      if (surface === "Handoff") await expect(picker.submit).toBeEnabled();
      else await expect(picker.submit).toBeDisabled();
    });
  }

  test("project change refreshes Default without freezing effort", async ({ page }) => {
    const picker = await open(page, "Spawn");
    if (picker.panel) await closeSpawnPanel(page, picker.panel);
    await chooseSpawnProject(page, "Other project");
    const updated = await openReasoning(page, "Spawn");
    await expectProjectEffort(updated, "low");
    expect(await submit(page, "Spawn", updated)).not.toHaveProperty("reasoningEffort");
  });

  for (const surface of surfaces) {
    test(`${surface}: incompatible model resets surface intent`, async ({ page }) => {
      const picker = await open(page, surface);
      await chooseEffort(picker, "high");
      await pickModel(page, picker, /Unsupported model/);
      await expectUnavailable(picker, "unsupported");
      if (picker.panel) await closeSpawnPanel(page, picker.panel);
      await expect(
        page.getByText(/High not offered by Unsupported model, using Default/i),
      ).toBeVisible();
      const body = await submit(page, surface, picker);
      if (surface === "Respawn" || surface === "Handoff")
        expect(body).toHaveProperty("reasoningEffort", null);
      else expect(body).not.toHaveProperty("reasoningEffort");
    });
  }

  test("capability failure disables reasoning without invented options", async ({ page }) => {
    const picker = await open(page, "Spawn");
    await page.route(/\/api\/models(\?.*)?$/, (route) =>
      route.fulfill({
        json: {
          agent: "codex",
          models: [{ id: modelId("codex"), label: "Reasoning model", isDefault: true }],
          defaultReasoningEfforts: [],
          reasoningError: "Capabilities unavailable",
        },
      }),
    );
    await chooseSpawnAgent(page, "codex");
    await expectUnavailable(picker, "unavailable");
  });

  test("OpenCode without a named model offers Pick a model", async ({ page }) => {
    const picker = await open(page, "Spawn");
    await page.route(/\/api\/models(\?.*)?$/, (route) =>
      route.fulfill({
        json: {
          agent: "opencode",
          models: [],
          defaultReasoningEfforts: [],
        },
      }),
    );
    await page.route(/\/api\/projects\/[^/]+\/spawn-defaults(\?.*)?$/, (route) =>
      route.fulfill({
        json: {
          model: null,
          worktree: true,
          reasoningEffort: null,
        },
      }),
    );
    await chooseSpawnAgent(page, "opencode");
    await expectUnavailable(picker, "model");
  });

  for (const surface of ["Respawn"] as const) {
    test(`${surface}: unsupported current resets clear`, async ({ page }) => {
      const picker = await open(page, surface, "claude", "max");
      await expectEffort(picker, "default");
      if (picker.panel) await closeSpawnPanel(page, picker.panel);
      await expect(
        page.getByText(/^Max not offered by (?:Reasoning model|this model), using Default$/i),
      ).toBeVisible();
      expect(await submit(page, surface, picker)).toHaveProperty("reasoningEffort", null);
    });
  }

  test("Handoff: source-agent Default clears even an unsupported old override", async ({
    page,
  }) => {
    const picker = await open(page, "Handoff", "claude", "max");
    await expectEffort(picker, "default");
    await expect(picker.field.locator("option").filter({ hasText: /current/ })).toHaveCount(0);
    expect(await submit(page, "Handoff", picker)).toHaveProperty("reasoningEffort", null);
  });

  test("loading and stale previous-agent response cannot overwrite options", async ({ page }) => {
    const picker = await open(page, "Spawn");
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(/\/api\/models(\?.*)?$/, async (route) => {
      const agent = new URL(route.request().url()).searchParams.get("agent");
      if (agent === "codex") await pending;
      await route.fulfill({
        json: {
          agent,
          defaultReasoningEfforts: [],
          models: [
            {
              id: modelId(agent as AgentName),
              label: "Reasoning model",
              isDefault: true,
              reasoningEfforts: agent === "codex" ? ["max"] : ["low"],
            },
          ],
        },
      });
    });
    await chooseSpawnAgent(page, "codex");
    await expect(page.getByRole("status", { name: "Resolving reasoning" })).toBeVisible();
    await chooseSpawnAgent(page, "cursor");
    await expectChoices(picker, ["default", "low"]);
    const staleReply = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === "/api/models" && url.searchParams.get("agent") === "codex";
    });
    release();
    expect(await (await staleReply).json()).toMatchObject({
      agent: "codex",
      models: [{ reasoningEfforts: ["max"] }],
    });
    await expectChoices(picker, ["default", "low"]);
    await chooseEffort(picker, "low");
    expect(await submit(page, "Spawn", picker)).toMatchObject({
      agent: "cursor",
      reasoningEffort: "low",
    });
  });

  test("fresh draft preserves explicit choice across reload", async ({ page }) => {
    const picker = await open(page, "Spawn");
    await chooseEffort(picker, "medium");
    await expect
      .poll(async () => page.evaluate(() => localStorage.getItem("spur:spawn-draft")))
      .toContain("medium");
    await page.reload();
    await page.getByRole("button", { name: /^spawn session$/i }).click();
    const restored = await openReasoning(page, "Spawn");
    await expectEffort(restored, "medium");
    expect(await submit(page, "Spawn", restored)).toHaveProperty("reasoningEffort", "medium");
  });

  for (const colorScheme of ["dark", "light"] as const) {
    test(`375px ${colorScheme}: square control, keyboard order, no overflow`, async ({ page }) => {
      await page.setViewportSize({ width: 375, height: 900 });
      await page.emulateMedia({ colorScheme });
      await page.addInitScript((theme) => localStorage.setItem("spur:theme", theme), colorScheme);
      const picker = await open(page, "Spawn");
      const defaultChoice = picker.field.getByRole("radio", { name: "Default", exact: true });
      await defaultChoice.focus();
      await page.keyboard.press("ArrowRight");
      const low = picker.field.getByRole("radio", { name: effortLabel.low, exact: true });
      await expect(low).toBeFocused();
      await expect(low).toBeChecked();
      const metrics = await picker.field.evaluate((element) => ({
        radius: getComputedStyle(element).borderRadius,
        width: element.getBoundingClientRect().width,
        top: element.getBoundingClientRect().top,
        overflow: document.documentElement.scrollWidth > innerWidth,
      }));
      expect(metrics.radius).toBe("0px");
      expect(metrics.overflow).toBe(false);
      expect(metrics.width).toBeGreaterThan(250);
      const modelBounds = await page
        .getByRole("searchbox", { name: "Search models" })
        .boundingBox();
      expect(modelBounds).not.toBeNull();
      if (modelBounds) expect(metrics.top).toBeGreaterThan(modelBounds.y);
    });
  }
});
