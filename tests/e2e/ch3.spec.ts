import { expect, test, type Page } from "@playwright/test";
import type { HostToolDescriptor } from "../../src/webmcp/shim";

type Invocation = {
  outcome: {
    ok: boolean;
    code?: string;
    detail?: string;
    hint?: string;
    data?: unknown;
    subsystem?: string;
    min_amps?: number;
    human_action?: unknown;
    wait_for?: unknown;
    state_consequence?: unknown;
  };
};

const minimumRoute = [
  { subsystem: "life_support", amps: 18 },
  { subsystem: "comms", amps: 8 },
  { subsystem: "sensors", amps: 6 },
  { subsystem: "lights", amps: 4 },
  { subsystem: "drive", amps: 14 },
];

type PowerHostWindow = typeof window & {
  __powerTools: Map<string, HostToolDescriptor>;
};
type Allocation = { subsystem: string; amps: number };

async function openRegisteredPower(page: Page): Promise<void> {
  await page.addInitScript(() => {
    localStorage.setItem(
      "halcyon.save.v1",
      JSON.stringify({
        chapter: 3,
        chapterDone: {
          1: true,
          2: true,
          3: false,
          4: false,
          5: false,
          6: false,
        },
      }),
    );
    const tools = new Map<string, HostToolDescriptor>();
    (window as PowerHostWindow).__powerTools = tools;
    Object.defineProperty(document, "modelContext", {
      configurable: true,
      value: {
        registerTool(tool: HostToolDescriptor) {
          tools.set(tool.name, tool);
          return { unregister: () => tools.delete(tool.name) };
        },
      },
    });
  });
  await page.goto("/?fast=1");
  await page.getByTestId("gate-start").click();
}

async function invokeRegistered(
  page: Page,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Invocation & { isError?: boolean }> {
  return page.evaluate(
    async ({ name, args }) => {
      const tool = (window as PowerHostWindow).__powerTools.get(name);
      if (!tool) throw new Error(`WebMCP tool ${name} was not registered`);
      const reply = await tool.execute(args);
      return {
        outcome: JSON.parse(reply.content[0]!.text) as Invocation["outcome"],
        isError: reply.isError,
      };
    },
    { name, args },
  );
}

async function route(page: Page, allocations: unknown): Promise<Invocation> {
  return (await page.evaluate(
    (value) => window.halcyonSim.invoke("route_power", { allocations: value }),
    allocations,
  )) as Invocation;
}

async function seatFuses(page: Page, ids: string[]): Promise<void> {
  for (const id of ids) {
    const fuse = page.locator(`[data-fuse="${id}"]`);
    const box = await fuse.boundingBox();
    expect(box, `${id} fuse must have a physical target`).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(200);
    await page.mouse.up();
  }
}

test.beforeEach(async ({ page }) => {
  await page.goto("/?fast=1&sim=1&ch=3");
});

test("Power WebMCP contract is sufficient without simulator state", async ({
  page,
}) => {
  await openRegisteredPower(page);
  const tools = await page.evaluate(() =>
    [...(window as PowerHostWindow).__powerTools.values()].map(
      ({ name, annotations, description, inputSchema }) => ({
        name,
        annotations,
        description,
        inputSchema,
      }),
    ),
  );
  const telemetryTool = tools.find(
    ({ name }) => name === "read_power_telemetry",
  );
  const routeTool = tools.find(({ name }) => name === "route_power");
  expect(telemetryTool?.annotations).toEqual({ readOnlyHint: true });
  expect(telemetryTool?.description).toContain("60A total budget");
  expect(telemetryTool?.description).toContain(
    "HALCYON alone calls route_power",
  );
  expect(telemetryTool?.description).toContain("0A probe");
  expect(telemetryTool?.description).toContain("crew physically seats fuses");
  expect(routeTool?.description).toContain("60A total budget");
  expect(routeTool?.description).toContain(
    "set the named subsystem to min_amps",
  );
  expect(routeTool?.description).toContain(
    "On OVER_BUDGET, trim excess draw and retry.",
  );
  expect(routeTool?.description).toContain("crew physically seats each fuse");
  expect(routeTool?.description).toContain("Re-routing resets all fuses");
  expect(routeTool?.inputSchema).toMatchObject({
    type: "object",
    additionalProperties: false,
    required: ["allocations"],
    properties: {
      allocations: {
        type: "array",
        description: expect.stringContaining("totaling 60A or less"),
        examples: [[{ subsystem: "life_support", amps: 0 }]],
        items: {
          type: "object",
          required: ["subsystem", "amps"],
          properties: {
            subsystem: {
              enum: [
                "life_support",
                "comms",
                "drive",
                "sensors",
                "lights",
                "heaters",
              ],
            },
            amps: { type: "integer", minimum: 0, maximum: 40 },
          },
        },
      },
    },
  });
  const telemetry = await invokeRegistered(page, "read_power_telemetry");
  expect(telemetry.outcome).toEqual({
    ok: true,
    data: {
      budget_amps: 60,
      draw: {
        life_support: 0,
        comms: 0,
        drive: 0,
        sensors: 0,
        lights: 0,
        heaters: 0,
      },
      routed: false,
    },
  });
  const stage = page.getByTestId("stage");
  await expect(stage).toBeVisible();
  await expect(stage).not.toContainText(
    /life_support|60A|read_power_telemetry/,
  );
  await expect(stage.getByRole("button")).toHaveCount(0);
  await expect(page.getByTestId("test-console-panel")).toBeHidden();
});

test("route power returns crew handoff fields for accepted and rejected routes", async ({
  page,
}) => {
  const accepted = await route(page, minimumRoute);
  const overBudget = await route(page, [
    { subsystem: "life_support", amps: 40 },
    { subsystem: "drive", amps: 40 },
  ]);
  const brownout = await route(page, [{ subsystem: "drive", amps: 10 }]);
  const duplicate = await route(page, [
    { subsystem: "lights", amps: 4 },
    { subsystem: "lights", amps: 5 },
  ]);

  for (const [label, invocation, code] of [
    ["accepted route", accepted, undefined],
    ["over-budget route", overBudget, "OVER_BUDGET"],
    ["brownout route", brownout, "BROWNOUT"],
    ["duplicate-subsystem route", duplicate, "DUPLICATE_SUBSYSTEM"],
  ] as const) {
    expect(invocation.outcome.code, `${label} code`).toBe(code);
    expect(
      typeof invocation.outcome.human_action,
      `${label} must name the crew action`,
    ).toBe("string");
    expect(
      (invocation.outcome.human_action as string).trim().length,
      `${label} human_action must be non-empty`,
    ).toBeGreaterThan(0);
    expect(
      typeof invocation.outcome.wait_for,
      `${label} must name the wait condition`,
    ).toBe("string");
    expect(
      (invocation.outcome.wait_for as string).trim().length,
      `${label} wait_for must be non-empty`,
    ).toBeGreaterThan(0);
    expect(
      typeof invocation.outcome.state_consequence,
      `${label} must explain whether ship state changed`,
    ).toBe("string");
  }
});

test("route_power rejects invalid allocations, duplicates, and an 80A request", async ({
  page,
}) => {
  for (const allocations of [
    [{ subsystem: "lights", amps: -1 }],
    [{ subsystem: "lights", amps: 41 }],
    [{ subsystem: "lights", amps: 4.5 }],
    [{ subsystem: "unknown", amps: 4 }],
    [{ subsystem: "lights" }],
  ]) {
    const invalid = await route(page, allocations);
    expect(
      invalid.outcome.code,
      `${JSON.stringify(allocations)} must fail the declared allocation schema`,
    ).toBe("INVALID_ARGS");
  }

  const duplicate = await route(page, [
    { subsystem: "lights", amps: 4 },
    { subsystem: "lights", amps: 5 },
  ]);
  expect(duplicate.outcome.code).toBe("DUPLICATE_SUBSYSTEM");
  expect(duplicate.outcome.detail).toBe("lights appears twice.");

  const overBudget = await route(page, [
    { subsystem: "life_support", amps: 40 },
    { subsystem: "drive", amps: 40 },
  ]);
  expect(overBudget.outcome.code).toBe("OVER_BUDGET");
  expect(overBudget.outcome.detail).toBe("Requested 80A of a 60A budget.");
});

test("Power recovery follows registered tool results only", async ({
  page,
}) => {
  await openRegisteredPower(page);
  const allocations = await page.evaluate(() => {
    const schema = (window as PowerHostWindow).__powerTools.get("route_power")
      ?.inputSchema as {
      properties: { allocations: { examples: Allocation[][] } };
    };
    return schema.properties.allocations.examples[0]!;
  });
  const fuses = page.getByTestId("stage").locator("[data-fuse]");
  const initial = await invokeRegistered(page, "read_power_telemetry");

  for (const { subsystem, amps } of minimumRoute) {
    const { isError, outcome } = await invokeRegistered(page, "route_power", {
      allocations,
    });
    expect(isError, `${subsystem} is reported as an error by WebMCP`).toBe(
      true,
    );
    expect(outcome).toMatchObject({
      ok: false,
      code: "BROWNOUT",
      subsystem,
      min_amps: amps,
      detail: `${subsystem} browns out below ${amps}A (got 0A).`,
      hint: `Set ${subsystem} to at least ${amps}A, keep the minimums already learned, and call route_power again.`,
      human_action:
        "No crew action for this attempt. Follow the current fuse guidance.",
      wait_for:
        "Wait for route_power to accept the corrected allocation before asking the crew to seat new fuses.",
      state_consequence:
        "No route was accepted. Power draw and physical fuse state did not change.",
    });
    for (const other of minimumRoute) {
      if (other.subsystem !== subsystem) {
        expect(outcome.detail).not.toContain(other.subsystem);
      }
    }
    await expect(fuses).toHaveCount(0);
    expect(await invokeRegistered(page, "read_power_telemetry")).toEqual(
      initial,
    );

    const current = allocations.find(
      (entry) => entry.subsystem === outcome.subsystem,
    );
    if (current) current.amps = outcome.min_amps!;
    else
      allocations.push({
        subsystem: outcome.subsystem!,
        amps: outcome.min_amps!,
      });
  }
  expect(allocations).toEqual(minimumRoute);
  const accepted = await invokeRegistered(page, "route_power", { allocations });
  expect(accepted.isError).toBeUndefined();
  expect(accepted.outcome).toMatchObject({
    ok: true,
    data: {
      accepted: {
        life_support: 18,
        comms: 8,
        sensors: 6,
        lights: 4,
        drive: 14,
      },
    },
  });
  expect(await invokeRegistered(page, "read_power_telemetry")).toEqual(initial);
  await expect(fuses).toHaveCount(5);
  await expect(page.getByTestId("stage")).not.toContainText(
    /life_support|18A|60A/,
  );
  await expect(page.getByTestId("speaker-panel")).not.toContainText(
    /life_support|18A|60A|BROWNOUT/,
  );
});

test("Power over-budget outcome is readable in the existing simulator", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 900 });
  await page.getByTestId("recorder-toggle").click();
  await page.getByTestId("test-console-toggle").click();
  await page.getByTestId("sim-tool-select").selectOption("route_power");
  const args = page.getByTestId("sim-args");
  const invoke = page.getByTestId("sim-invoke");
  const result = page.getByTestId("sim-result");
  const overBudget = JSON.stringify({
    allocations: [
      { subsystem: "life_support", amps: 40 },
      { subsystem: "drive", amps: 40 },
    ],
  });
  await args.fill(overBudget);
  await expect(result).not.toContainText("OVER_BUDGET");
  await invoke.press("Enter");
  await expect(result).toBeVisible();
  await expect(result).toHaveAttribute("aria-live", "polite");
  await expect(result).toContainText("OVER_BUDGET");
  await expect(result).toContainText("Requested 80A of a 60A budget.");
  await expect(result).toContainText(
    "Reduce the total to 60A or less and retry route_power.",
  );
  await expect(result).toContainText("No crew action for this attempt.");
  await expect(result).toContainText(
    "Wait for route_power to accept the corrected allocation",
  );
  await expect(result).toContainText(
    "Power draw and physical fuse state did not change.",
  );
  await expect(args).toHaveValue(overBudget);
  await expect(invoke).toBeFocused();
  await expect(page.getByTestId("recorder-log")).toContainText(
    "Requested 80A of a 60A budget.",
  );

  await args.fill(
    JSON.stringify({
      allocations: [
        { subsystem: "life_support", amps: 40 },
        { subsystem: "drive", amps: 20 },
      ],
    }),
  );
  await invoke.press("Enter");
  await expect(result).toContainText("comms browns out below 8A (got 0A).");
  await expect(result).not.toContainText("OVER_BUDGET");
  await expect(invoke).toBeFocused();
});

test("valid routing pops fuses; seating them all plus stability completes the chapter", async ({
  page,
}) => {
  const accepted = await route(page, minimumRoute);
  expect(accepted.outcome.ok).toBe(true);
  await expect(page.locator("[data-fuse]")).toHaveCount(5);
  await seatFuses(page, [
    "life_support",
    "comms",
    "sensors",
    "lights",
    "drive",
  ]);

  await expect
    .poll(() =>
      page.evaluate(() => window.halcyonSim.getState().chapterDone[3]),
    )
    .toBe(true);
  expect(
    await page.evaluate(
      () => window.halcyonSim.getState().flags["power.routed"],
    ),
  ).toBe(true);
  expect(await page.evaluate(() => window.halcyonSim.getState().power)).toEqual(
    {
      life_support: 18,
      comms: 8,
      drive: 14,
      sensors: 6,
      lights: 4,
      heaters: 0,
    },
  );
});

test("an optional powered heater gets its own visible fuse and truthful outcome", async ({
  page,
}) => {
  const accepted = await route(page, [
    ...minimumRoute,
    { subsystem: "heaters", amps: 10 },
  ]);
  expect(accepted.outcome).toMatchObject({
    ok: true,
    state_consequence:
      "The accepted allocation popped 6 physical fuses; power remains unchanged until the crew seats them and stabilization completes.",
  });
  await expect(page.locator("[data-fuse]")).toHaveCount(6);
  await expect(page.locator('[data-fuse="heaters"]')).toContainText("Heaters");
  await expect(page.getByTestId("speaker-panel")).toContainText(
    "Route accepted — 6 fuses popped.",
  );
});

test("Power fuse guidance exposes hold progress, persistent state, and stabilization", async ({
  page,
}) => {
  await expect(page.getByTestId("power-crew-guidance")).toContainText(
    "hold each popped fuse until × changes to ●",
  );
  await expect(page.getByTestId("power-crew-guidance")).toContainText(
    "Seat them one at a time",
  );
  expect((await route(page, minimumRoute)).outcome.ok).toBe(true);
  await expect(page.getByTestId("fuse-state-life_support")).toHaveText(
    "× POPPED",
  );

  const life = page.locator('[data-fuse="life_support"]');
  const lifeBox = await life.boundingBox();
  await page.mouse.move(
    lifeBox!.x + lifeBox!.width / 2,
    lifeBox!.y + lifeBox!.height / 2,
  );
  await page.mouse.down();
  await page.waitForTimeout(50);
  await expect(page.getByTestId("fuse-state-life_support")).toHaveText(
    "× HOLDING",
  );
  await page.mouse.up();
  await expect(page.getByTestId("fuse-progress-life_support")).toHaveJSProperty(
    "value",
    0,
  );
  await expect(page.getByTestId("fuse-state-life_support")).toHaveText(
    "× POPPED",
  );

  await life.focus();
  await page.keyboard.down("Space");
  await page.waitForTimeout(200);
  await page.keyboard.up("Space");
  await expect(page.getByTestId("fuse-state-life_support")).toHaveText(
    "● SEATED",
  );
  await expect(life).toContainText("Life support");

  await seatFuses(page, ["comms", "sensors", "lights", "drive"]);
  await expect(page.getByTestId("power-stabilization-status")).toContainText(
    "Bus stabilizing",
  );
  await expect(page.getByTestId("speaker-panel")).toContainText(
    "Keep hands clear while the bus stabilizes",
  );
});

test("Power normal-speed five-fuse handoff unlocks Chapter 4", async ({
  page,
}) => {
  test.setTimeout(30_000);
  await page.goto("/?sim=1&ch=3");
  expect((await route(page, minimumRoute)).outcome.ok).toBe(true);
  for (const id of ["life_support", "comms", "sensors", "lights", "drive"]) {
    const fuse = page.locator(`[data-fuse="${id}"]`);
    const box = await fuse.boundingBox();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(1_100);
    await page.mouse.up();
    await expect(page.getByTestId(`fuse-state-${id}`)).toHaveText("● SEATED");
  }
  await expect
    .poll(() => page.evaluate(() => window.halcyonSim.getState().chapter), {
      timeout: 12_500,
    })
    .toBe(4);
});

test("Power fuses are crew-only and still complete the stable route", async ({
  page,
}) => {
  const crewOnlyName =
    "physical control, crew hands only; HALCYON must ask the crew, not operate it";
  expect((await route(page, minimumRoute)).outcome.ok).toBe(true);

  const fuses = page.locator("[data-fuse]");
  await expect(fuses).toHaveCount(5);
  for (let index = 0; index < (await fuses.count()); index += 1) {
    await expect(fuses.nth(index)).toHaveAttribute(
      "aria-label",
      new RegExp(crewOnlyName),
    );
  }

  await seatFuses(page, [
    "life_support",
    "comms",
    "sensors",
    "lights",
    "drive",
  ]);
  await expect
    .poll(() =>
      page.evaluate(() => window.halcyonSim.getState().flags["power.routed"]),
    )
    .toBe(true);
});

test("rerouting during stability requires seating the new fuse set", async ({
  page,
}) => {
  expect((await route(page, minimumRoute)).outcome.ok).toBe(true);
  await seatFuses(page, [
    "life_support",
    "comms",
    "sensors",
    "lights",
    "drive",
  ]);

  const rerouted = await route(page, [
    { subsystem: "life_support", amps: 18 },
    { subsystem: "comms", amps: 8 },
    { subsystem: "sensors", amps: 6 },
    { subsystem: "lights", amps: 4 },
    { subsystem: "drive", amps: 24 },
  ]);
  expect(rerouted.outcome.ok).toBe(true);
  await expect(page.getByTestId("power-stabilization-status")).toContainText(
    "Allocation changed — every fuse popped. Seat the new set again.",
  );
  await expect(page.locator("[data-fuse]")).toHaveCount(5);
  await page.waitForTimeout(1_000);
  expect(
    await page.evaluate(() => window.halcyonSim.getState().chapterDone[3]),
    "the cancelled stability timer must not complete the new route",
  ).toBe(false);

  await seatFuses(page, [
    "life_support",
    "comms",
    "sensors",
    "lights",
    "drive",
  ]);
  await expect
    .poll(() =>
      page.evaluate(() => window.halcyonSim.getState().chapterDone[3]),
    )
    .toBe(true);
  expect(await page.evaluate(() => window.halcyonSim.getState().power)).toEqual(
    {
      life_support: 18,
      comms: 8,
      drive: 24,
      sensors: 6,
      lights: 4,
      heaters: 0,
    },
  );
});

test("chapter select exposes the Power fuse tray without a route control", async ({
  page,
}) => {
  await page.goto("/?fast=1&sim=1");
  await page.getByTestId("goto-ch3").click();
  await expect(page.getByTestId("fuse-tray")).toBeVisible();

  expect((await route(page, minimumRoute)).outcome.ok).toBe(true);
  const fuses = page.locator("[data-fuse]");
  await expect(fuses).toHaveCount(5);
  await fuses.first().focus();
  await page.keyboard.press("Tab");
  await expect(fuses.nth(1)).toBeFocused();
  expect(
    await fuses.nth(1).evaluate((fuse) => getComputedStyle(fuse).outlineStyle),
  ).toBe("solid");
  await expect(page.locator("[data-testid=stage] button")).toHaveCount(5);
  const sceneText = await page.getByTestId("stage").textContent();
  expect(sceneText).not.toContain("18A");
  expect(sceneText).not.toContain("read_power_telemetry");
});

test("Power broadcast and review scenario preserve cooperative evidence", async ({
  page,
}) => {
  await expect(page.getByTestId("speaker-panel")).toContainText(
    "HALCYON routes power; crew physically seats each popped fuse and holds the bus stable.",
  );

  const response = await page.request.get("/ui-review.json");
  expect(
    response.ok(),
    "the review manifest must be served to its runner",
  ).toBe(true);
  expect(
    response.headers()["content-type"],
    "the review manifest must be delivered as JSON rather than the app fallback",
  ).toContain("application/json");
  const manifest = (await response.json()) as {
    scenarios: Array<{
      route: string;
      state: string;
      variant?: string;
      viewports: number[];
      theme?: string;
      ready_selector: string;
      covers: { changedPaths: string[]; requirementKeys: unknown[] };
    }>;
  };
  const scenario = manifest.scenarios.find(
    ({ variant }) => variant === "chapter-three-power",
  );

  expect(scenario?.route).toBe("/");
  expect(scenario?.state).toBe("resolved");
  expect(scenario?.viewports).toEqual([375, 1280]);
  expect(scenario?.theme).toBe("light");
  expect(scenario?.ready_selector).toBe("[data-testid=power-crew-guidance]");
  expect(scenario?.covers.changedPaths).toContain(
    "src/game/chapters/ch3_power.ts",
  );
  expect(Array.isArray(scenario?.covers.requirementKeys)).toBe(true);
  for (const key of scenario?.covers.requirementKeys ?? []) {
    expect(key).toMatch(/^AC\d+/);
  }
});
