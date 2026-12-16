import { afterEach, describe, expect, it, vi } from "vitest";
import { CHAPTERS } from "../../src/game/chapters";
import type { ChapterCtx } from "../../src/game/chapters/types";
import { initialState, Store } from "../../src/game/store";
import { T } from "../../src/game/timings";
import { ToolRegistry, type ModelContextHost } from "../../src/webmcp/registry";
import type { HostToolDescriptor } from "../../src/webmcp/shim";
import type { ToolOutcome } from "../../src/webmcp/types";
import type { AudioEngine } from "../../src/audio/engine";
import type { Recorder } from "../../src/ui/recorder";
import type { Speaker } from "../../src/ui/speaker";

function chapterContext(host: ModelContextHost): ChapterCtx {
  return {
    isSimulatorSession: false,
    store: new Store(initialState()),
    registry: new ToolRegistry(host, vi.fn()),
    audio: { alarm: vi.fn(), click: vi.fn() } as unknown as AudioEngine,
    speaker: { say: vi.fn() } as unknown as Speaker,
    recorder: { addHuman: vi.fn() } as unknown as Recorder,
    stage: {} as HTMLElement,
    complete: vi.fn(),
  };
}

function registeredPower() {
  const registered = new Map<string, HostToolDescriptor>();
  const context = chapterContext({
    register(tool) {
      registered.set(tool.name, tool);
      return { abort() {}, ready: Promise.resolve() };
    },
  });
  const chapter = CHAPTERS[3]!;
  context.registry.setTools(chapter.tools(context));
  return {
    telemetry: registered.get("read_power_telemetry")!,
    route: registered.get("route_power")!,
  };
}

async function invoke(tool: HostToolDescriptor, args: Record<string, unknown>) {
  const reply = await tool.execute(args);
  return JSON.parse(reply.content[0]!.text) as ToolOutcome & {
    subsystem?: string;
    min_amps?: number;
  };
}

describe("Chapter 3 Power", () => {
  afterEach(() => CHAPTERS[3]!.unmount());

  it("registers the budget, division of work, and a schema-valid starting probe", async () => {
    const { telemetry, route } = registeredPower();
    expect(telemetry.annotations?.readOnlyHint).toBe(true);
    expect(telemetry.description).toContain("60A total budget");
    expect(telemetry.description).toContain("HALCYON alone calls route_power");
    expect(telemetry.description).toContain("0A probe");
    expect(telemetry.description).toContain("crew physically seats");
    expect(route.description).toContain("60A total budget");
    expect(route.description).toContain("set the named subsystem to min_amps");
    expect(route.description).toContain(
      "On OVER_BUDGET, trim excess draw and retry.",
    );
    expect(route.description).toContain("crew physically seats each fuse");
    expect(route.description).toContain("Re-routing resets all fuses");
    expect(route.inputSchema).toMatchObject({
      type: "object",
      required: ["allocations"],
      additionalProperties: false,
      properties: {
        allocations: {
          type: "array",
          minItems: 1,
          maxItems: 6,
          description: expect.stringContaining("totaling 60A or less"),
          examples: [[{ subsystem: "life_support", amps: 0 }]],
          items: {
            type: "object",
            required: ["subsystem", "amps"],
            additionalProperties: false,
            properties: {
              subsystem: {
                type: "string",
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
    expect(await invoke(telemetry, {})).toEqual({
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
    expect(T.fuseSeatMs).toBe(1_000);
  });

  it("distinguishes invalid arguments, duplicates, and an over-budget route", async () => {
    const { route } = registeredPower();
    for (const amps of [-1, 41]) {
      expect(
        await invoke(route, { allocations: [{ subsystem: "lights", amps }] }),
        `${amps}A is outside the declared range`,
      ).toMatchObject({ ok: false, code: "INVALID_ARGS" });
    }
    const duplicate = await invoke(route, {
      allocations: [
        { subsystem: "lights", amps: 4 },
        { subsystem: "lights", amps: 5 },
      ],
    });
    expect(duplicate).toMatchObject({ ok: false, code: "DUPLICATE_SUBSYSTEM" });

    const overBudget = await invoke(route, {
      allocations: [
        { subsystem: "life_support", amps: 40 },
        { subsystem: "drive", amps: 40 },
      ],
    });
    expect(overBudget).toMatchObject({
      ok: false,
      code: "OVER_BUDGET",
      detail: "Requested 80A of a 60A budget.",
      requested_amps: 80,
      budget_amps: 60,
      hint: "Reduce the total to 60A or less and retry route_power. Trim excess draw while keeping learned minimums.",
      human_action:
        "No crew action for this attempt. Follow the current fuse guidance.",
      wait_for:
        "Wait for route_power to accept the corrected allocation before asking the crew to seat new fuses.",
      state_consequence:
        "No route was accepted. Power draw and physical fuse state did not change.",
    });

    const allocations = [
      { subsystem: "life_support", amps: 40 },
      { subsystem: "drive", amps: 20 },
      { subsystem: "comms", amps: 0 },
      { subsystem: "sensors", amps: 0 },
      { subsystem: "lights", amps: 0 },
      { subsystem: "heaters", amps: 0 },
    ];
    expect(
      await invoke(route, { allocations }),
      "exactly 60A reaches the next minimum",
    ).toMatchObject({ code: "BROWNOUT", subsystem: "comms", min_amps: 8 });
    allocations[1]!.amps = 21;
    expect(
      await invoke(route, { allocations }),
      "61A exceeds the budget",
    ).toMatchObject({
      code: "OVER_BUDGET",
      requested_amps: 61,
      budget_amps: 60,
    });
    expect(
      await invoke(route, { allocations: [] }),
      "at least one allocation is required",
    ).toMatchObject({
      code: "INVALID_ARGS",
      detail: "args.allocations needs at least 1 items",
    });
    expect(
      await invoke(route, {
        allocations: [...allocations, { subsystem: "heaters", amps: 0 }],
      }),
      "seven entries fail schema validation before budget or duplicate checks",
    ).toMatchObject({
      code: "INVALID_ARGS",
      detail: "args.allocations allows at most 6 items",
    });
  });

  it("accepts the five-fuse route learned from registered WebMCP responses", async () => {
    const { telemetry, route } = registeredPower();
    const learned = new Map([["life_support", 0]]);
    const allocations = () =>
      Array.from(learned, ([subsystem, amps]) => ({ subsystem, amps }));
    const initial = await invoke(telemetry, {});

    for (const [subsystem, amps] of [
      ["life_support", 18],
      ["comms", 8],
      ["sensors", 6],
      ["lights", 4],
      ["drive", 14],
    ] as const) {
      const brownout = await invoke(route, { allocations: allocations() });
      expect(
        brownout,
        `${subsystem} must be the only next minimum exposed by the route`,
      ).toMatchObject({
        ok: false,
        code: "BROWNOUT",
        subsystem,
        min_amps: amps,
        detail: expect.stringContaining(
          `${subsystem} browns out below ${amps}A`,
        ),
        hint: `Set ${subsystem} to at least ${amps}A, keep the minimums already learned, and call route_power again.`,
        human_action:
          "No crew action for this attempt. Follow the current fuse guidance.",
        wait_for:
          "Wait for route_power to accept the corrected allocation before asking the crew to seat new fuses.",
        state_consequence:
          "No route was accepted. Power draw and physical fuse state did not change.",
      });
      expect(
        await invoke(telemetry, {}),
        `${subsystem} rejection keeps live draw unchanged`,
      ).toEqual(initial);
      learned.set(brownout.subsystem!, brownout.min_amps!);
    }

    expect(await invoke(route, { allocations: allocations() })).toMatchObject({
      ok: true,
      state_consequence: expect.stringContaining("popped 5 physical fuses"),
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
    expect(
      await invoke(telemetry, {}),
      "crew still has to seat and stabilize the fuses",
    ).toEqual(initial);
  });
});
