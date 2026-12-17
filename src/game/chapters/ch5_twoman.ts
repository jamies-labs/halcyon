import { el } from "../../ui/dom";
import type { ToolDef } from "../../webmcp/types";
import { FAST, T } from "../timings";
import { FLAGS, type Chapter, type ChapterCtx } from "./types";

const PERIOD_MS = FAST ? 3_000 : 12_000;
const SAFE_BAND = [30, 55] as const;
const CREW_BRIEFING =
  "Before arming, ask the crew to press CREW READY and start their two-control hold when the ship displays ARMED.";
const ARM_EXPIRED =
  "Purge arm window expired before a continuous two-control hold completed.";
const POINTER_RELEASE_REASONS: Record<string, string> = {
  pointerleave: "pointer left the vent",
  pointercancel: "pointer cancelled",
  lostpointercapture: "pointer capture lost",
};
type VentSide = "left" | "right";
type InputSource = "pointer" | "keyboard";
type VentState = "READY" | "HELD" | "RELEASED";

let startedAt = 0;
let armedUntil = 0;
let crewReady = false;
let purgeComplete = false;
let overlap: { startedAt: number; timer: number } | null = null;
let watch: number | null = null;
let disarmTimer: number | null = null;
let armGeneration = 0;
let cleanup: Array<() => void> = [];
const leftSources = new Set<InputSource>();
const rightSources = new Set<InputSource>();
const pointerIds: Record<VentSide, number | null> = { left: null, right: null };
let leftState: VentState = "READY";
let rightState: VentState = "READY";
let resetCause = "Waiting for crew-ready acknowledgement.";

let leftControl: HTMLButtonElement | null = null;
let rightControl: HTMLButtonElement | null = null;
let leftStatus: HTMLElement | null = null;
let rightStatus: HTMLElement | null = null;
let ring: HTMLElement | null = null;
let ringText: HTMLElement | null = null;
let handoffStatus: HTMLElement | null = null;
let crewReadyStatus: HTMLElement | null = null;
let armCountdown: HTMLElement | null = null;
let resetStatus: HTMLElement | null = null;

function pressure(): number {
  return (
    55 + 35 * Math.sin((2 * Math.PI * (Date.now() - startedAt)) / PERIOD_MS)
  );
}

function isInSafeBand(value: number): boolean {
  return value >= SAFE_BAND[0] && value <= SAFE_BAND[1];
}

function isArmed(): boolean {
  return performance.now() < armedUntil;
}

function sourcesFor(side: VentSide): Set<InputSource> {
  return side === "left" ? leftSources : rightSources;
}

function setProgress(value: number): void {
  const percentage = Math.floor(value * 100);
  ring?.style.setProperty("--hold-progress", String(percentage / 100));
  ring?.setAttribute("aria-valuenow", String(percentage));
  ring?.setAttribute("aria-valuetext", `${percentage}% complete`);
  if (ringText) ringText.textContent = `${percentage}%`;
}

function renderVentState(side: VentSide): void {
  const state = side === "left" ? leftState : rightState;
  const control = side === "left" ? leftControl : rightControl;
  const status = side === "left" ? leftStatus : rightStatus;
  const name = side === "left" ? "VENT A" : "VENT B";
  if (!status || status.textContent === state) return;
  status.textContent = state;
  control?.classList.toggle("vent-held", state === "HELD");
  control?.setAttribute("aria-pressed", String(state === "HELD"));
  control?.setAttribute(
    "aria-label",
    `${name} ${state} — physical control, crew hands only; HALCYON must ask the crew, not operate it`,
  );
}

function updateSurface(): void {
  renderVentState("left");
  renderVentState("right");
  const remaining = armedUntil - performance.now();
  const armed = remaining > 0;
  leftControl?.classList.toggle("vent-armed", armed);
  rightControl?.classList.toggle("vent-armed", armed);
  if (armCountdown) {
    const seconds = Math.ceil(remaining / 1_000);
    const countdown = purgeComplete
      ? "PURGE COMPLETE — drive pressure is safe."
      : armed
        ? `ARMED — ${seconds} ${seconds === 1 ? "second" : "seconds"} remaining`
        : crewReady
          ? "Crew ready — waiting for HALCYON to arm the full window."
          : "Not armed — acknowledge crew ready first.";
    if (armCountdown.textContent !== countdown)
      armCountdown.textContent = countdown;
  }
  if (resetStatus && resetStatus.textContent !== resetCause)
    resetStatus.textContent = resetCause;
}

function clearOverlap(): void {
  if (overlap) window.clearTimeout(overlap.timer);
  overlap = null;
}

function resetOverlap(ctx: ChapterCtx, reason: string): void {
  if (overlap) ctx.recorder.addHuman(`Hold reset — ${reason}`);
  clearOverlap();
  if (!purgeComplete) {
    setProgress(0);
    resetCause = reason;
  }
  updateSurface();
}

function startOverlap(ctx: ChapterCtx): void {
  const hold = {
    startedAt: performance.now(),
    timer: window.setTimeout(() => {
      if (
        overlap !== hold ||
        !isArmed() ||
        ctx.store.get().flags[FLAGS.drivePurged] === true
      )
        return;
      overlap = null;
      ctx.store.update((state) => {
        state.flags[FLAGS.drivePurged] = true;
      });
      purgeComplete = true;
      armedUntil = 0;
      armGeneration += 1;
      if (disarmTimer !== null) window.clearTimeout(disarmTimer);
      disarmTimer = null;
      setProgress(1);
      ctx.audio.chime();
      ctx.recorder.addHuman("Two-control hold reached 100% — drive purged.");
      if (handoffStatus)
        handoffStatus.textContent = "PURGE COMPLETE — Chapter 6 unlocked.";
      resetCause = "Success: uninterrupted two-control hold complete.";
      updateSurface();
      ctx.speaker.say(
        "Purge complete. Textbook two-man rule, crew. The drive is clean.",
        "calm",
      );
      ctx.complete();
    }, T.holdMs),
  };
  overlap = hold;
  resetCause = "Both controls held — keep holding continuously.";
  ctx.recorder.addHuman("VENT A and VENT B overlap started.");
}

function setInput(
  ctx: ChapterCtx,
  side: VentSide,
  source: InputSource,
  held: boolean,
  reason: string,
): void {
  const sources = sourcesFor(side);
  if (sources.has(source) === held) return;
  const wasHeld = sources.size > 0;
  if (held) sources.add(source);
  else sources.delete(source);
  const nowHeld = sources.size > 0;
  const name = side === "left" ? "VENT A" : "VENT B";
  const change = `${name} ${held ? "held" : "released"} (${reason}).`;
  ctx.recorder.addHuman(change);
  if (wasHeld === nowHeld) return;

  const state = nowHeld ? "HELD" : "RELEASED";
  if (side === "left") leftState = state;
  else rightState = state;
  if (!nowHeld && !purgeComplete) {
    resetOverlap(
      ctx,
      isArmed() ? `${change} Hold both vents again from 0%.` : change,
    );
    return;
  }
  if (!overlap && isArmed() && leftSources.size && rightSources.size)
    startOverlap(ctx);
  updateSurface();
}

function releaseCapture(side: VentSide): void {
  const id = pointerIds[side];
  if (id === null) return;
  pointerIds[side] = null;
  const control = side === "left" ? leftControl : rightControl;
  if (control?.hasPointerCapture(id)) control.releasePointerCapture(id);
}

function clearHeldInputs(ctx: ChapterCtx, reason: string): void {
  releaseCapture("left");
  releaseCapture("right");
  if (leftSources.size) leftState = "RELEASED";
  if (rightSources.size) rightState = "RELEASED";
  for (const source of leftSources)
    ctx.recorder.addHuman(`VENT A released (${source}) — ${reason}`);
  for (const source of rightSources)
    ctx.recorder.addHuman(`VENT B released (${source}) — ${reason}`);
  leftSources.clear();
  rightSources.clear();
  resetOverlap(ctx, reason);
}

function resetChapterState(): void {
  for (const dispose of cleanup) dispose();
  cleanup = [];
  releaseCapture("left");
  releaseCapture("right");
  clearOverlap();
  if (watch !== null) window.clearInterval(watch);
  if (disarmTimer !== null) window.clearTimeout(disarmTimer);
  armGeneration += 1;
  startedAt = 0;
  armedUntil = 0;
  crewReady = false;
  purgeComplete = false;
  watch = null;
  disarmTimer = null;
  leftSources.clear();
  rightSources.clear();
  leftState = "READY";
  rightState = "READY";
  resetCause = "Waiting for crew-ready acknowledgement.";
  leftControl = null;
  rightControl = null;
  leftStatus = null;
  rightStatus = null;
  ring = null;
  ringText = null;
  handoffStatus = null;
  crewReadyStatus = null;
  armCountdown = null;
  resetStatus = null;
}

export const ch5: Chapter = {
  id: 5,
  title: "Two-Man Rule",
  tools(ctx: ChapterCtx): ToolDef[] {
    return [
      {
        name: "read_gauge",
        description:
          "HALCYON reads the drive pressure and crew-ready state. First ask the crew to use the visible ready control. Then poll until pressure is 30–55, call arm_purge, and wait while the crew alone holds two physical vent controls simultaneously.",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          properties: {},
        },
        readOnly: true,
        execute: () => ({
          ok: true,
          human_action: CREW_BRIEFING,
          wait_for:
            "Wait for crew_ready true, pressure inside the safe band, then an armed purge or completion.",
          data: {
            pressure: Number(pressure().toFixed(1)),
            safe_band: [...SAFE_BAND],
            crew_ready: crewReady,
            armed: isArmed(),
            purged: ctx.store.get().flags[FLAGS.drivePurged] === true,
          },
        }),
      },
      {
        name: "arm_purge",
        description:
          "HALCYON alone arms the drive purge. It must first receive the crew's visible ready acknowledgement, then call inside the 30–55 pressure band. Arming opens a full visible countdown; the crew completes the purge with two simultaneous physical controls (VENT A plus Space, both touch vents, or A plus Space).",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          properties: {},
        },
        execute: () => {
          if (!crewReady) {
            return {
              ok: false,
              code: "CREW_NOT_READY",
              detail:
                "The crew has not acknowledged that both controls are ready.",
              hint: "Ask the crew to press CREW READY, then poll read_gauge and arm inside the safe band.",
              human_action: CREW_BRIEFING,
              wait_for:
                "Wait for read_gauge to report crew_ready true before trying arm_purge again.",
              state_consequence:
                "The purge remains unarmed and drive.purged remains false.",
            };
          }

          const value = pressure();
          if (!isInSafeBand(value)) {
            return {
              ok: false,
              code: "PRESSURE_OUT_OF_BAND",
              detail: "Drive pressure is outside the safe band.",
              hint: "Poll read_gauge and call arm_purge the moment the pressure enters the band. The crew-ready acknowledgement remains active.",
              human_action:
                "Ask the ready crew to keep both physical vent controls clear until HALCYON arms the purge.",
              wait_for:
                "Wait for read_gauge to report pressure inside the safe band before calling arm_purge again.",
              state_consequence:
                "The purge remains unarmed and drive.purged remains false.",
            };
          }

          clearHeldInputs(
            ctx,
            "Purge armed: release any pre-held input, then start a fresh two-control hold.",
          );
          armedUntil = performance.now() + T.armWindowMs;
          const generation = ++armGeneration;
          if (handoffStatus)
            handoffStatus.textContent =
              "ARMED: begin a fresh two-control hold now and keep both held to 100%.";
          if (disarmTimer !== null) window.clearTimeout(disarmTimer);
          disarmTimer = window.setTimeout(() => {
            if (generation !== armGeneration) return;
            armedUntil = 0;
            disarmTimer = null;
            if (ctx.store.get().flags[FLAGS.drivePurged] === true) return;
            clearHeldInputs(ctx, ARM_EXPIRED);
            if (handoffStatus)
              handoffStatus.textContent =
                "Arm window expired. HALCYON can arm again.";
            ctx.speaker.say(
              "Arm window expired. Release both controls; HALCYON can time another attempt.",
              "dry",
            );
            ctx.recorder.addHuman(ARM_EXPIRED);
          }, T.armWindowMs);
          updateSurface();
          ctx.audio.alarm();
          ctx.speaker.say(
            "HALCYON has armed the full purge window. Crew: hold VENT A plus SPACE, both touch vents, or A plus SPACE until progress reaches 100%.",
            "urgent",
          );
          ctx.recorder.addHuman(
            `Purge armed — ${T.armWindowMs / 1_000}-second crew window opened.`,
          );

          return {
            ok: true,
            human_action:
              "Ask the crew to start a fresh simultaneous two-control hold: VENT A plus Space, both touch vents, or keyboard A plus Space.",
            wait_for:
              "Wait for purge or arm-window expiry; poll read_gauge until purged is true or armed is false.",
            state_consequence:
              "The purge is armed for the full visible crew window; drive.purged remains false until the uninterrupted hold completes.",
            data: {
              armed_for_ms: T.armWindowMs,
              next: "Crew must hold two controls simultaneously until progress reaches 100%.",
            },
          };
        },
      },
    ];
  },
  mount(ctx: ChapterCtx): void {
    resetChapterState();
    startedAt = Date.now();

    leftStatus = el("span", {
      class: "vent-state",
      "data-testid": "vent-left-state",
      "aria-live": "polite",
    });
    rightStatus = el("span", {
      class: "vent-state",
      "data-testid": "vent-right-state",
      "aria-live": "polite",
    });
    leftControl = el(
      "button",
      {
        type: "button",
        class: "vent-handle",
        "data-testid": "vent-left",
        "aria-pressed": "false",
      },
      el("strong", {}, "VENT A"),
      el("span", {}, "Pointer, touch, or A key"),
      leftStatus,
    );
    rightControl = el(
      "button",
      {
        type: "button",
        class: "vent-handle vent-key",
        "data-testid": "vent-right",
        "aria-pressed": "false",
      },
      el("strong", {}, "VENT B"),
      el("span", {}, "Space key or touch"),
      rightStatus,
    );
    ringText = el("span", { class: "hold-ring-text" }, "0%");
    ring = el(
      "div",
      {
        class: "hold-ring",
        "data-testid": "hold-ring",
        "aria-label": "Two-control purge hold progress",
        "aria-valuemin": "0",
        "aria-valuemax": "100",
        "aria-valuenow": "0",
        "aria-valuetext": "0% complete",
        role: "progressbar",
      },
      ringText,
    );
    handoffStatus = el(
      "p",
      {
        class: "ch5-handoff-status",
        "data-testid": "ch5-handoff-status",
        "aria-live": "polite",
      },
      "Step 1: confirm CREW READY. Step 2: HALCYON arms. Step 3: hold two controls to 100%.",
    );
    crewReadyStatus = el(
      "p",
      {
        class: "crew-action-status",
        "data-testid": "ch5-crew-ready-status",
        "aria-live": "polite",
      },
      "NOT READY — HALCYON cannot arm yet.",
    );
    armCountdown = el(
      "p",
      {
        class: "arm-countdown",
        "data-testid": "ch5-arm-countdown",
        role: "timer",
      },
      "Not armed — acknowledge crew ready first.",
    );
    resetStatus = el(
      "p",
      {
        class: "hold-reset-status",
        "data-testid": "ch5-reset-status",
        "aria-live": "assertive",
      },
      resetCause,
    );
    const readyButton = el(
      "button",
      { type: "button", class: "crew-ready", "data-testid": "ch5-crew-ready" },
      "CREW READY — both controls clear",
    );
    readyButton.addEventListener("click", () => {
      crewReady = true;
      readyButton.disabled = true;
      if (handoffStatus)
        handoffStatus.textContent =
          "CREW READY — hold both vents when this status reads ARMED.";
      if (crewReadyStatus)
        crewReadyStatus.textContent = `CREW READY — HALCYON may arm a full ${T.armWindowMs / 1_000}-second window.`;
      resetCause = "Crew ready. Keep both controls clear until HALCYON arms.";
      ctx.recorder.addHuman("Crew ready for Chapter 5 two-control hold.");
      ctx.speaker.say(
        "Crew ready confirmed. HALCYON will arm when pressure enters the safe band.",
        "calm",
      );
      updateSurface();
      leftControl?.focus();
    });

    const bindPointer = (side: VentSide, control: HTMLButtonElement): void => {
      const down = (event: PointerEvent): void => {
        if (event.button !== 0 || pointerIds[side] !== null) return;
        control.setPointerCapture(event.pointerId);
        pointerIds[side] = event.pointerId;
        setInput(ctx, side, "pointer", true, "pointer down");
      };
      const release = (event: PointerEvent): void => {
        if (event.pointerId !== pointerIds[side]) return;
        releaseCapture(side);
        setInput(
          ctx,
          side,
          "pointer",
          false,
          POINTER_RELEASE_REASONS[event.type] ?? "pointer released",
        );
      };
      const blurControl = (event: FocusEvent): void => {
        // Moving between vents is part of the chord when the crew uses two fingers or Space first.
        if (
          event.relatedTarget === leftControl ||
          event.relatedTarget === rightControl
        )
          return;
        releaseCapture(side);
        setInput(ctx, side, "pointer", false, "vent lost focus");
        setInput(ctx, side, "keyboard", false, "vent lost focus");
      };
      control.addEventListener("pointerdown", down);
      control.addEventListener("pointerup", release);
      control.addEventListener("pointerleave", release);
      control.addEventListener("pointercancel", release);
      control.addEventListener("lostpointercapture", release);
      control.addEventListener("blur", blurControl);
      cleanup.push(() => {
        control.removeEventListener("pointerdown", down);
        control.removeEventListener("pointerup", release);
        control.removeEventListener("pointerleave", release);
        control.removeEventListener("pointercancel", release);
        control.removeEventListener("lostpointercapture", release);
        control.removeEventListener("blur", blurControl);
      });
    };
    bindPointer("left", leftControl);
    bindPointer("right", rightControl);

    const keyDown = (event: KeyboardEvent): void => {
      const side =
        event.code === "KeyA"
          ? "left"
          : event.code === "Space"
            ? "right"
            : null;
      if (!side) return;
      const target = event.target as HTMLElement | null;
      if (
        target !== leftControl &&
        target !== rightControl &&
        target?.closest?.(
          "button:enabled, input, select, textarea, [contenteditable]",
        )
      )
        return;
      event.preventDefault();
      if (!event.repeat)
        setInput(ctx, side, "keyboard", true, `${event.code} down`);
    };
    const keyUp = (event: KeyboardEvent): void => {
      const side =
        event.code === "KeyA"
          ? "left"
          : event.code === "Space"
            ? "right"
            : null;
      if (!side || !sourcesFor(side).has("keyboard")) return;
      event.preventDefault();
      setInput(ctx, side, "keyboard", false, `${event.code} up`);
    };
    const blur = (): void => {
      if (leftSources.size || rightSources.size)
        clearHeldInputs(
          ctx,
          "Window lost focus. Hold reset to prevent a stuck input.",
        );
    };
    const visibilityChange = (): void => {
      if (document.hidden && (leftSources.size || rightSources.size))
        clearHeldInputs(
          ctx,
          "Page became hidden. Hold reset to prevent a stuck input.",
        );
    };
    window.addEventListener("keydown", keyDown);
    window.addEventListener("keyup", keyUp);
    window.addEventListener("blur", blur);
    document.addEventListener?.("visibilitychange", visibilityChange);
    cleanup.push(() => {
      window.removeEventListener("keydown", keyDown);
      window.removeEventListener("keyup", keyUp);
      window.removeEventListener("blur", blur);
      document.removeEventListener?.("visibilitychange", visibilityChange);
    });

    watch = window.setInterval(() => {
      updateSurface();
      if (overlap)
        setProgress(
          Math.min(0.99, (performance.now() - overlap.startedAt) / T.holdMs),
        );
    }, 50);

    ctx.stage.append(
      el(
        "section",
        { class: "crew-action ch5-crew-action" },
        el("h2", {}, "CREW ACTION"),
        el(
          "p",
          {},
          "After HALCYON arms, hold both vents for two seconds. Use VENT A + Space, both touch vents, or A + Space.",
        ),
        readyButton,
        crewReadyStatus!,
      ),
      handoffStatus!,
      armCountdown!,
      el("div", { class: "vent-row" }, leftControl!, ring!, rightControl!),
      resetStatus!,
    );
    updateSurface();
    ctx.speaker.say(
      "Crew, confirm ready first. HALCYON will read pressure and arm; you will hold two physical vent controls together.",
      "dry",
    );
  },
  unmount(): void {
    resetChapterState();
  },
};
