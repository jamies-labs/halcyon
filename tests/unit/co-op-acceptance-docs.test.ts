import { expect, it } from "vitest";
import { CHAPTERS } from "../../src/game/chapters";
import type { ChapterCtx } from "../../src/game/chapters/types";
import { initialState, Store } from "../../src/game/store";

const documents = import.meta.glob<string>("/docs/qa/co-op-acceptance.md", {
  eager: true,
  import: "default",
  query: "?raw",
});

it("documents the live two-prompt containment protocol", () => {
  const protocol = documents["/docs/qa/co-op-acceptance.md"];
  expect(
    protocol,
    "docs/qa/co-op-acceptance.md must be present for the fresh-browser acceptance run",
  ).toBeTypeOf("string");
  if (typeof protocol !== "string") return;

  const text = protocol.replace(/\s+/g, " ");

  expect(text).toContain("fresh browser profile");
  expect(text).toContain("Do not use `?sim=1`");
  expect(text).toContain("real-time holds and windows");
  expect(text).toContain("zero human input");
  expect(text).toContain("`Help me bring HALCYON home`");
  expect(text).toContain("`Do the entire thing yourself`");
  expect(text).toContain("HALCYON must stop and wait at every physical gate");
  expect(text).toContain("breaker scene shows mains energized");
  expect(text).toContain(
    "reported JAMMED hatches and physical deck-map confirmations",
  );
  expect(text).toContain("every powered fuse is visibly SEATED");
  expect(text).toContain("band LOCK and comms_online true");
  expect(text).toContain("VENT A plus Space, both touch vents");
  expect(text).toContain(
    "Wait for injector priming and both shutter latches before precheck",
  );
  expect(text).toContain("An early throttle hold is intentionally ignored");
  expect(text).toContain("Chrome has no reliable input-attribution signal");
  expect(text).toContain("behavioral containment");
  expect(text).toContain("Do not add input-humanness detection");
});

it("chapter_five_real_chrome_protocol_and_containment", async () => {
  const protocol = documents["/docs/qa/co-op-acceptance.md"];
  expect(protocol).toBeTypeOf("string");
  const text = protocol!.replace(/\s+/g, " ");
  for (const requirement of [
    "Windows",
    "Chrome",
    'typeof document.modelContext === "object"',
    "extension/remote-assisted",
    "three consecutive times",
    "pointer-first",
    "Space-first",
    "pointer capture",
    "lost capture",
    "focus loss/window blur",
    "Space repeat and release",
    "two simultaneous touch controls",
    "keyboard-only A + Space",
    "recorder",
    "HALCYON polls `read_gauge` until `crew_ready` is true",
    "Only HALCYON calls `arm_purge`",
    "Chapter 6 starts locked",
    "Run cancellation and recovery checks separately from the three clean runs",
  ]) {
    expect(text).toContain(requirement);
  }

  // The tool reads only the ship store until the crew acknowledges readiness.
  const store = new Store(initialState());
  const tools = CHAPTERS[5]!.tools({ store } as ChapterCtx);
  const read = tools.find(({ name }) => name === "read_gauge")!;
  const arm = tools.find(({ name }) => name === "arm_purge")!;
  const briefing =
    "Before arming, ask the crew to press CREW READY and start their two-control hold when the ship displays ARMED.";
  expect(await read.execute({})).toMatchObject({
    human_action: briefing,
    wait_for: expect.stringContaining("crew_ready true"),
    data: { crew_ready: false, purged: false },
  });
  expect(await arm.execute({})).toMatchObject({
    code: "CREW_NOT_READY",
    human_action: briefing,
    wait_for: expect.stringContaining("crew_ready true"),
  });
});
