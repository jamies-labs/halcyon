import { afterEach, describe, expect, it, vi } from "vitest";
import { CHAPTERS } from "../../src/game/chapters";
import type { ChapterCtx } from "../../src/game/chapters/types";
import { initialState, Store } from "../../src/game/store";
import { T } from "../../src/game/timings";
import type { AudioEngine } from "../../src/audio/engine";
import type { Recorder } from "../../src/ui/recorder";
import type { Speaker } from "../../src/ui/speaker";
import { outcomeSummary } from "../../src/ui/outcome";
import { ToolRegistry } from "../../src/webmcp/registry";

type Listener = (event: Event) => void;

class FakeElement {
  readonly children: FakeElement[] = [];
  readonly listeners = new Map<string, Listener[]>();
  readonly attributes = new Map<string, string>();
  readonly classList = { toggle: vi.fn() };
  readonly style = { setProperty: vi.fn() };
  readonly focus = vi.fn();
  textContent = "";
  private readonly capturedPointers = new Set<number>();

  append(...children: FakeElement[]): void {
    this.children.push(...children);
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  setPointerCapture(id: number): void {
    this.capturedPointers.add(id);
  }

  hasPointerCapture(id: number): boolean {
    return this.capturedPointers.has(id);
  }

  releasePointerCapture(id: number): void {
    this.capturedPointers.delete(id);
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter(
        (current) => current !== listener,
      ),
    );
  }

  dispatch(type: string, event: Event): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function chapterContext(stage: HTMLElement): ChapterCtx {
  return {
    isSimulatorSession: false,
    store: new Store(initialState()),
    registry: new ToolRegistry(null, vi.fn()),
    audio: { alarm: vi.fn(), chime: vi.fn() } as unknown as AudioEngine,
    speaker: { say: vi.fn() } as unknown as Speaker,
    recorder: { addHuman: vi.fn() } as unknown as Recorder,
    stage,
    complete: vi.fn(),
  };
}

function mountTwoManRule() {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const documentEvents = Object.assign(new FakeElement(), { hidden: false });
  const windowEvents = new FakeElement();
  vi.stubGlobal(
    "document",
    Object.assign(documentEvents, {
      createElement: () => new FakeElement(),
      createTextNode: (text: string) =>
        Object.assign(new FakeElement(), { textContent: text }),
    }),
  );
  vi.stubGlobal(
    "window",
    Object.assign(windowEvents, {
      setInterval: globalThis.setInterval,
      clearInterval: globalThis.clearInterval,
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    }),
  );
  const stage = new FakeElement();
  const ctx = chapterContext(stage as unknown as HTMLElement);
  CHAPTERS[5]!.mount(ctx);
  const tools = CHAPTERS[5]!.tools(ctx);
  ctx.registry.setTools(tools);
  const control = (id: string): FakeElement => {
    const pending = [stage];
    for (const node of pending) {
      if (node.attributes.get("data-testid") === id) return node;
      pending.push(...node.children);
    }
    throw new Error(`Chapter 5 did not mount [data-testid=${id}]`);
  };
  const pointer = (
    side: "left" | "right",
    type: string,
    pointerId = 1,
    button = 0,
  ) => {
    const target = control(`vent-${side}`);
    if (type === "lostpointercapture") target.releasePointerCapture(pointerId);
    target.dispatch(type, { type, pointerId, button } as PointerEvent);
  };
  const key = (
    type: "keydown" | "keyup",
    code = "Space",
    repeat = false,
    target?: Pick<HTMLElement, "closest">,
  ) => {
    const preventDefault = vi.fn();
    windowEvents.dispatch(type, {
      code,
      repeat,
      target,
      preventDefault,
    } as unknown as KeyboardEvent);
    return preventDefault;
  };
  const progress = () => control("hold-ring").attributes.get("aria-valuenow");
  const state = (side: "left" | "right") =>
    control(`vent-${side}-state`).textContent;
  const reason = () => control("ch5-reset-status").textContent;
  const ready = () =>
    control("ch5-crew-ready").dispatch("click", new Event("click"));
  const arm = async () =>
    (await ctx.registry.invoke("arm_purge", {}, "sim")).outcome;
  return {
    ctx,
    control,
    documentEvents,
    windowEvents,
    pointer,
    key,
    progress,
    state,
    reason,
    ready,
    arm,
  };
}

describe("Chapter 5 Two-Man Rule", () => {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;

  afterEach(() => {
    CHAPTERS[5]?.unmount();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: originalDocument,
    });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: originalWindow,
    });
  });

  it("starts the Chapter Five drive state as explicitly not purged", () => {
    expect(
      initialState().flags["drive.purged"],
      "a lone handle must leave the observable purge state false, not unset",
    ).toBe(false);
  });

  it("requires_armed_continuous_two_control_overlap", async () => {
    const { ctx, control, pointer, key, progress, ready, arm } =
      mountTwoManRule();
    const purged = () => ctx.store.get().flags["drive.purged"];
    expect(await arm()).toMatchObject({ ok: false, code: "CREW_NOT_READY" });
    ready();
    for (const side of ["left", "right"]) {
      control(`vent-${side}`).dispatch("click", new Event("click"));
    }
    await vi.advanceTimersByTimeAsync(T.holdMs);
    expect(
      purged(),
      "clicking both vents and acknowledging ready cannot purge",
    ).toBe(false);

    pointer("left", "pointerdown");
    key("keydown");
    await vi.advanceTimersByTimeAsync(T.holdMs);
    expect(progress(), "an unarmed chord cannot start the hold").toBe("0");
    expect(purged(), "an unarmed chord cannot purge").toBe(false);

    // Start the arm at 55, then release the pre-held chord.
    vi.setSystemTime(0);
    expect(await arm()).toMatchObject({ ok: true });
    pointer("left", "pointerup");
    key("keyup");
    pointer("left", "pointerdown", 1, 2);
    key("keydown");
    await vi.advanceTimersByTimeAsync(T.holdMs);
    expect(purged(), "a secondary pointer button plus Space cannot purge").toBe(
      false,
    );
    key("keyup");

    pointer("left", "pointerdown");
    await vi.advanceTimersByTimeAsync(T.holdMs);
    expect(purged(), "an armed lone pointer cannot purge").toBe(false);
    key("keydown");
    await vi.advanceTimersByTimeAsync(T.holdMs - 50);
    expect(purged(), "an overlap interrupted 50ms early cannot purge").toBe(
      false,
    );
    key("keyup");
    expect(progress(), "release immediately returns progress to zero").toBe(
      "0",
    );

    // Start off the 50ms UI refresh cadence and jump the wall clock mid-hold.
    await vi.advanceTimersByTimeAsync(17);
    key("keydown");
    vi.setSystemTime(120_000);
    await vi.advanceTimersByTimeAsync(T.holdMs - 1);
    expect(
      purged(),
      "elapsed time from the old hold or wall clock cannot count",
    ).toBe(false);
    expect(progress(), "an unfinished hold never displays 100%").not.toBe(
      "100",
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(purged(), "the full uninterrupted new overlap purges").toBe(true);
    expect(progress()).toBe("100");
    expect(ctx.complete).toHaveBeenCalledOnce();
    key("keyup");
    pointer("left", "pointerup");
    expect(
      progress(),
      "releasing after completion keeps the result visible",
    ).toBe("100");
  });

  it("arms inside the inclusive pressure band and rejects values just outside", async () => {
    const { arm, ready } = mountTwoManRule();
    ready();
    const elapsedAtThirty =
      12_000 * ((Math.PI + Math.asin(25 / 35)) / (2 * Math.PI));
    const clock = vi.spyOn(Date, "now");
    for (const [label, elapsed, ok] of [
      ["30", elapsedAtThirty, true],
      ["just below 30", elapsedAtThirty + 1, false],
      ["55", 0, true],
      ["just above 55", 1, false],
    ] as const) {
      clock.mockReturnValue(elapsed);
      const result = await arm();
      expect(result.ok, `arm_purge at pressure ${label}`).toBe(ok);
      if (!ok) expect(result).toMatchObject({ code: "PRESSURE_OUT_OF_BAND" });
    }
  });

  it("keeps live gauge readings out of the visible tool summaries", async () => {
    const { arm, ctx, ready } = mountTwoManRule();
    ready();
    vi.setSystemTime(3_000);
    const reading = (await ctx.registry.invoke("read_gauge", {}, "agent"))
      .outcome;
    expect(reading).toMatchObject({ ok: true, data: { pressure: 90 } });
    expect(outcomeSummary(reading)).toContain("crew_ready=true");
    expect(outcomeSummary(reading)).not.toContain("pressure=90");
    expect(outcomeSummary(reading)).not.toContain("safe_band");
    const rejected = await arm();
    expect(rejected).toMatchObject({
      ok: false,
      code: "PRESSURE_OUT_OF_BAND",
      detail: "Drive pressure is outside the safe band.",
    });
    expect(outcomeSummary(rejected)).not.toContain("90.0");
  });

  it("moves focus to the first vent after crew ready and leaves Space usable in other controls", () => {
    const { control, key, ready, state } = mountTwoManRule();
    ready();
    expect(control("vent-left").focus).toHaveBeenCalledOnce();
    const outside = {
      closest: vi.fn(() => control("ch5-crew-ready") as unknown as HTMLElement),
    };
    expect(key("keydown", "Space", false, outside)).not.toHaveBeenCalled();
    expect(
      state("right"),
      "Space in a non-vent control does not hold VENT B",
    ).toBe("READY");
  });

  it("opens the full readable countdown only after crew readiness and a safe arm call", async () => {
    const { arm, control, ctx, key, pointer, progress, ready } =
      mountTwoManRule();
    const handoff = control("ch5-handoff-status");
    const countdown = control("ch5-arm-countdown");
    const windowSeconds = T.armWindowMs / 1_000;

    expect(handoff.children[0]?.textContent).toContain("confirm CREW READY");
    expect(await arm()).toMatchObject({ ok: false, code: "CREW_NOT_READY" });
    expect(countdown.textContent).toBe(
      "Not armed — acknowledge crew ready first.",
    );

    ready();
    expect(handoff.textContent).toBe(
      "CREW READY — hold both vents when this status reads ARMED.",
    );
    expect(control("ch5-crew-ready-status").textContent).toContain(
      `full ${windowSeconds}-second window`,
    );
    await vi.advanceTimersByTimeAsync(T.armWindowMs + 1_000);
    expect(countdown.textContent).toBe(
      "Crew ready — waiting for HALCYON to arm the full window.",
    );

    vi.setSystemTime(7_000); // Safely inside the normal drive pressure band.
    expect(await arm()).toMatchObject({
      ok: true,
      data: { armed_for_ms: T.armWindowMs },
    });
    expect(countdown.attributes.get("role")).toBe("timer");
    await vi.advanceTimersByTimeAsync(250);
    expect(countdown.textContent).toBe(
      `ARMED — ${windowSeconds} seconds remaining`,
    );
    await vi.advanceTimersByTimeAsync(750);
    expect(countdown.textContent).toBe(
      `ARMED — ${windowSeconds - 1} seconds remaining`,
    );
    await vi.advanceTimersByTimeAsync(T.armWindowMs - 2_000);
    pointer("left", "pointerdown");
    key("keydown", "KeyA");
    key("keydown");
    await vi.advanceTimersByTimeAsync(999);
    expect(countdown.textContent).toBe("ARMED — 1 second remaining");
    expect(Number(progress())).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(handoff.textContent).toBe(
      "Arm window expired. HALCYON can arm again.",
    );
    expect(ctx.store.get().flags["drive.purged"]).toBe(false);
    expect(progress()).toBe("0");
    expect(ctx.recorder.addHuman).toHaveBeenCalledWith(
      "VENT A released (pointer) — Purge arm window expired before a continuous two-control hold completed.",
    );
    expect(ctx.recorder.addHuman).toHaveBeenCalledWith(
      "VENT A released (keyboard) — Purge arm window expired before a continuous two-control hold completed.",
    );
    expect(ctx.recorder.addHuman).toHaveBeenCalledWith(
      "Purge arm window expired before a continuous two-control hold completed.",
    );
  });

  it.each([
    ["pointerup", "pointer released"],
    ["pointerleave", "pointer left the vent"],
    ["pointercancel", "pointer cancelled"],
    ["lostpointercapture", "pointer capture lost"],
    ["focus loss", "vent lost focus"],
    ["Space focus loss", "vent lost focus"],
    ["Space release", "Space up"],
    ["window blur", "Window lost focus"],
    ["page hidden", "Page became hidden"],
  ])(
    "resets_held_state_for_capture_loss_blur_and_space_release (%s)",
    async (action, cause) => {
      const {
        documentEvents,
        windowEvents,
        control,
        pointer,
        key,
        progress,
        state,
        reason,
        ready,
        arm,
      } = mountTwoManRule();
      ready();
      expect((await arm()).ok).toBe(true);
      key("keyup");
      expect(
        state("right"),
        "a release for a key we never held is ignored",
      ).toBe("READY");
      expect(reason()).toContain("Purge armed");

      key("keydown");
      pointer("left", "pointerdown");
      const left = control("vent-left");
      const right = control("vent-right");
      expect(left.hasPointerCapture(1), "VENT A owns the active pointer").toBe(
        true,
      );
      right.dispatch("blur", { relatedTarget: left } as unknown as FocusEvent);
      expect(
        state("right"),
        "focus passing between vents preserves Space",
      ).toBe("HELD");
      pointer("left", "pointerup", 99);
      expect(state("left"), "a foreign pointer cannot release VENT A").toBe(
        "HELD",
      );
      await vi.advanceTimersByTimeAsync(200);
      const previousProgress = Number(progress());
      expect(
        previousProgress,
        "the hold must be in progress before interruption",
      ).toBeGreaterThan(0);
      key("keydown", "Space", true);
      expect(Number(progress()), "Space repeat must not restart the hold").toBe(
        previousProgress,
      );

      if (action === "focus loss") left.dispatch("blur", new Event("blur"));
      else if (action === "Space focus loss")
        right.dispatch("blur", new Event("blur"));
      else if (action === "window blur")
        windowEvents.dispatch("blur", new Event("blur"));
      else if (action === "page hidden") {
        documentEvents.hidden = true;
        documentEvents.dispatch(
          "visibilitychange",
          new Event("visibilitychange"),
        );
      } else if (action === "Space release") key("keyup");
      else pointer("left", action);

      expect(progress(), `${action} resets the overlap`).toBe("0");
      expect(reason(), `${action} is explained to the crew`).toContain(cause);
      const spaceLost =
        action === "Space release" || action === "Space focus loss";
      expect(state("left")).toBe(spaceLost ? "HELD" : "RELEASED");
      expect(state("right")).toBe(
        spaceLost || action === "window blur" || action === "page hidden"
          ? "RELEASED"
          : "HELD",
      );
      expect(left.hasPointerCapture(1)).toBe(spaceLost);

      if (!spaceLost) pointer("left", "lostpointercapture");
      key("keydown", "Space", true);
      expect(
        progress(),
        "trailing capture loss and key repeat cannot restart the hold",
      ).toBe("0");
      expect(
        reason(),
        "a trailing event cannot overwrite the deciding cause",
      ).toContain(cause);
    },
  );

  it("keeps a vent held while its other active input remains down", async () => {
    const { control, ctx, pointer, key, progress, state, reason, ready, arm } =
      mountTwoManRule();
    ready();
    expect((await arm()).ok).toBe(true);
    pointer("left", "pointerdown");
    pointer("right", "pointerdown", 2);
    key("keydown");
    await vi.advanceTimersByTimeAsync(200);
    const previousProgress = Number(progress());
    expect(previousProgress).toBeGreaterThan(0);
    pointer("right", "pointercancel", 2);
    expect(control("vent-right").hasPointerCapture(2)).toBe(false);
    expect(state("right")).toBe("HELD");
    expect(progress()).toBe(String(previousProgress));
    expect(ctx.recorder.addHuman).toHaveBeenCalledWith(
      "VENT B held (Space down).",
    );
    expect(ctx.recorder.addHuman).toHaveBeenCalledWith(
      "VENT B released (pointer cancelled).",
    );
    expect(ctx.recorder.addHuman).not.toHaveBeenCalledWith(
      expect.stringMatching(/^Hold reset/),
    );
    key("keyup");
    expect(state("right")).toBe("RELEASED");
    expect(state("left")).toBe("HELD");
    expect(progress()).toBe("0");
    expect(reason()).toContain("Space up");
    expect(ctx.recorder.addHuman).toHaveBeenLastCalledWith(
      "Hold reset — VENT B released (Space up). Hold both vents again from 0%.",
    );
  });

  it("declares the Two-Man Rule agent and crew handoff across tools, vents, and broadcast", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);

    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        createElement: () => new FakeElement(),
        createTextNode: () => new FakeElement(),
      },
    });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        setInterval: globalThis.setInterval.bind(globalThis),
        clearInterval: globalThis.clearInterval.bind(globalThis),
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    const stage = new FakeElement();
    const context = chapterContext(stage as unknown as HTMLElement);
    const chapter = CHAPTERS[5]!;
    chapter.mount(context);
    const tools = chapter.tools(context);
    const read = tools.find((tool) => tool.name === "read_gauge")!;
    const arm = tools.find((tool) => tool.name === "arm_purge")!;
    const crewOnlyLabel =
      "physical control, crew hands only; HALCYON must ask the crew, not operate it";

    expect(read.description).toBe(
      "HALCYON reads the drive pressure and crew-ready state. First ask the crew to use the visible ready control. Then poll until pressure is 30–55, call arm_purge, and wait while the crew alone holds two physical vent controls simultaneously.",
    );
    expect(arm.description).toBe(
      "HALCYON alone arms the drive purge. It must first receive the crew's visible ready acknowledgement, then call inside the 30–55 pressure band. Arming opens a full visible countdown; the crew completes the purge with two simultaneous physical controls (VENT A plus Space, both touch vents, or A plus Space).",
    );

    expect(await arm.execute({})).toMatchObject({
      ok: false,
      code: "CREW_NOT_READY",
      state_consequence:
        "The purge remains unarmed and drive.purged remains false.",
    });

    const ready = stage.children[0]?.children[2];
    ready?.dispatch("click", new Event("click"));

    vi.setSystemTime(3_000);
    const outside = await arm.execute({});
    expect(outside).toMatchObject({
      ok: false,
      code: "PRESSURE_OUT_OF_BAND",
      human_action:
        "Ask the ready crew to keep both physical vent controls clear until HALCYON arms the purge.",
      wait_for:
        "Wait for read_gauge to report pressure inside the safe band before calling arm_purge again.",
    });

    // 7 seconds is safely within the 30–55 band; the mathematical upper
    // boundary at 6 seconds rounds above 55 in JavaScript floating point.
    vi.setSystemTime(7_000);
    const inside = await arm.execute({});
    expect(inside).toMatchObject({
      ok: true,
      human_action:
        "Ask the crew to start a fresh simultaneous two-control hold: VENT A plus Space, both touch vents, or keyboard A plus Space.",
      wait_for:
        "Wait for purge or arm-window expiry; poll read_gauge until purged is true or armed is false.",
    });
    expect(context.speaker.say).toHaveBeenLastCalledWith(
      "HALCYON has armed the full purge window. Crew: hold VENT A plus SPACE, both touch vents, or A plus SPACE until progress reaches 100%.",
      "urgent",
    );

    const left = stage.children[3]?.children[0];
    const right = stage.children[3]?.children[2];
    expect(left?.attributes.get("aria-label")).toContain(crewOnlyLabel);
    expect(right?.attributes.get("aria-label")).toContain(crewOnlyLabel);
    chapter.unmount();
  });

  it("requires a fresh full hold after every successful arm", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);

    const windowListeners = new Map<string, Listener[]>();
    const addWindowListener = (type: string, listener: Listener): void => {
      windowListeners.set(type, [
        ...(windowListeners.get(type) ?? []),
        listener,
      ]);
    };
    const removeWindowListener = (type: string, listener: Listener): void => {
      windowListeners.set(
        type,
        (windowListeners.get(type) ?? []).filter(
          (current) => current !== listener,
        ),
      );
    };
    const dispatchWindow = (type: string, event: Event): void => {
      for (const listener of windowListeners.get(type) ?? []) listener(event);
    };

    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        createElement: () => new FakeElement(),
        createTextNode: () => new FakeElement(),
      },
    });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        setInterval: globalThis.setInterval.bind(globalThis),
        clearInterval: globalThis.clearInterval.bind(globalThis),
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
        addEventListener: addWindowListener,
        removeEventListener: removeWindowListener,
      },
    });

    const stage = new FakeElement();
    const context = chapterContext(stage as unknown as HTMLElement);
    const chapter = CHAPTERS[5];
    expect(
      chapter,
      "Chapter 5 must be registered in the production router",
    ).toBeDefined();
    chapter!.mount(context);
    const arm = chapter!
      .tools(context)
      .find((tool) => tool.name === "arm_purge");
    const ready = stage.children[0]?.children[2];
    const left = stage.children[3]?.children[0];

    expect(left, "the mounted surface must expose the left vent").toBeDefined();
    ready?.dispatch("click", new Event("click"));
    expect((await arm!.execute({})).ok).toBe(true);
    left!.dispatch("pointerdown", { pointerId: 1, button: 0 } as PointerEvent);
    dispatchWindow("keydown", {
      code: "Space",
      preventDefault: vi.fn(),
    } as unknown as KeyboardEvent);
    await vi.advanceTimersByTimeAsync(100);

    vi.setSystemTime(6_800);
    expect(
      (await arm!.execute({})).ok,
      "re-arming inside the safe band must succeed",
    ).toBe(true);
    expect(
      left!.hasPointerCapture(1),
      "re-arming releases the old pointer capture",
    ).toBe(false);
    await vi.advanceTimersByTimeAsync(T.holdMs - 50);
    expect(
      context.store.get().flags["drive.purged"],
      "hold time from the first window must not carry into the re-armed window",
    ).toBe(false);

    await vi.advanceTimersByTimeAsync(100);
    expect(
      context.store.get().flags["drive.purged"],
      "re-arming must clear pre-held inputs instead of carrying them forward",
    ).toBe(false);

    left!.dispatch("pointerup", {
      pointerId: 1,
      type: "pointerup",
    } as PointerEvent);
    dispatchWindow("keyup", {
      code: "Space",
      preventDefault: vi.fn(),
    } as unknown as KeyboardEvent);
    left!.dispatch("pointerdown", { pointerId: 2, button: 0 } as PointerEvent);
    dispatchWindow("keydown", {
      code: "Space",
      repeat: false,
      preventDefault: vi.fn(),
    } as unknown as KeyboardEvent);
    await vi.advanceTimersByTimeAsync(T.holdMs + 100);
    expect(context.store.get().flags["drive.purged"]).toBe(true);
    expect(
      context.complete,
      "the full new hold must complete Chapter 5",
    ).toHaveBeenCalledOnce();
    chapter!.unmount();
  });

  it("keeps a later arming window live if an earlier expiry callback is already queued", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);

    let nextTimerId = 0;
    const queuedExpiry = new Map<number, () => void>();
    const windowListeners = new Map<string, Listener[]>();
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        createElement: () => new FakeElement(),
        createTextNode: () => new FakeElement(),
      },
    });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        setInterval: globalThis.setInterval.bind(globalThis),
        clearInterval: globalThis.clearInterval.bind(globalThis),
        setTimeout: (callback: () => void) => {
          const id = ++nextTimerId;
          queuedExpiry.set(id, callback);
          return id;
        },
        // An expiry task that has already reached the event queue cannot be
        // unscheduled. Keep it callable to model that browser boundary.
        clearTimeout: vi.fn(),
        addEventListener: (type: string, listener: Listener) => {
          windowListeners.set(type, [
            ...(windowListeners.get(type) ?? []),
            listener,
          ]);
        },
        removeEventListener: (type: string, listener: Listener) => {
          windowListeners.set(
            type,
            (windowListeners.get(type) ?? []).filter(
              (current) => current !== listener,
            ),
          );
        },
      },
    });

    const stage = new FakeElement();
    const context = chapterContext(stage as unknown as HTMLElement);
    const chapter = CHAPTERS[5]!;
    chapter.mount(context);
    const tools = chapter.tools(context);
    const arm = tools.find((tool) => tool.name === "arm_purge")!;
    const read = tools.find((tool) => tool.name === "read_gauge")!;

    stage.children[0]?.children[2]?.dispatch("click", new Event("click"));
    expect((await arm.execute({})).ok).toBe(true);
    const firstExpiry = queuedExpiry.get(1);
    expect(
      firstExpiry,
      "the first arm must schedule an expiry callback",
    ).toBeDefined();

    vi.setSystemTime(6_800);
    expect((await arm.execute({})).ok).toBe(true);
    firstExpiry!();

    const reading = await read.execute({});
    if (!reading.ok) {
      throw new Error(
        "read_gauge must succeed after the stale expiry callback",
      );
    }
    expect(
      reading.data,
      "an obsolete expiry callback must not disarm the latest window",
    ).toMatchObject({ armed: true });
    chapter.unmount();
  });

  it("silences an already-queued expiry callback after Chapter Five unmounts", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);

    let nextTimerId = 0;
    const queuedExpiry = new Map<number, () => void>();
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        createElement: () => new FakeElement(),
        createTextNode: () => new FakeElement(),
      },
    });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        setInterval: globalThis.setInterval.bind(globalThis),
        clearInterval: globalThis.clearInterval.bind(globalThis),
        setTimeout: (callback: () => void) => {
          const id = ++nextTimerId;
          queuedExpiry.set(id, callback);
          return id;
        },
        clearTimeout: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    const firstStage = new FakeElement();
    const firstContext = chapterContext(firstStage as unknown as HTMLElement);
    const chapter = CHAPTERS[5]!;
    chapter.mount(firstContext);
    const arm = chapter
      .tools(firstContext)
      .find((tool) => tool.name === "arm_purge")!;

    firstStage.children[0]?.children[2]?.dispatch("click", new Event("click"));
    expect((await arm.execute({})).ok).toBe(true);
    const firstExpiry = queuedExpiry.get(1);
    expect(
      firstExpiry,
      "arming must schedule an expiry callback",
    ).toBeDefined();

    chapter.unmount();
    chapter.mount(chapterContext(new FakeElement() as unknown as HTMLElement));
    firstExpiry!();

    expect(
      firstContext.speaker.say,
      "an expiry queued before unmount must not broadcast into an abandoned chapter",
    ).toHaveBeenCalledTimes(3);
    expect(
      firstContext.recorder.addHuman,
      "an expiry queued before unmount must not append a stale recorder entry",
    ).toHaveBeenCalledTimes(2);
    chapter.unmount();
  });
});
