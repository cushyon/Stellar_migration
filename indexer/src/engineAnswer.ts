import type { StrategyAnswer } from "./engine.js";
import type { StepResult } from "./cycle.js";

export interface EngineAnswerContext {
  /// `initial_capital` and `max_nav` of the request.
  initialCapital: number;
  maxNav: number;
  /// `floor_bps` and `lockin_bps` of the vault config.
  floorBps: number;
  lockinBps: number;
  sumTolerancePct: number;
}

/// The engine answered, but the keeper must not trade on this answer.
export class EngineAnswerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EngineAnswerError";
  }
}

const NUMBER_FIELDS = [
  "percentageAsset1",
  "percentageAsset2",
  "limitOrderPrice",
  "quantityRisky",
  "quantitySafe",
  "newNav",
  "newMaxNav",
  "floorValue",
  "ratchetSteps",
] as const;

// Room for the rounding of float arithmetic only. These are not risk values:
// one basis point of floor is more than 100000 times the second one.
const PERCENT_ROUNDING = 1e-6;
const RATIO_ROUNDING = 1e-9;

function refuse(message: string): never {
  throw new EngineAnswerError(message);
}

/// Returns the answer as it is, or throws `EngineAnswerError`.
export function validateEngineAnswer(answer: unknown, ctx: EngineAnswerContext): StrategyAnswer {
  if (typeof answer !== "object" || answer === null) refuse("the answer is not an object");
  const fields = answer as Record<string, unknown>;
  for (const name of NUMBER_FIELDS) {
    const value = fields[name];
    if (typeof value !== "number" || !Number.isFinite(value)) refuse(`${name} is not a finite number`);
  }
  const checked = answer as StrategyAnswer;

  for (const name of ["percentageAsset1", "percentageAsset2"] as const) {
    const value = checked[name];
    if (value < -PERCENT_ROUNDING || value > 100 + PERCENT_ROUNDING) refuse(`${name} is ${value}, outside 0 to 100`);
  }
  const sum = checked.percentageAsset1 + checked.percentageAsset2;
  if (Math.abs(sum - 100) > ctx.sumTolerancePct + PERCENT_ROUNDING) {
    refuse(`the two percentages add up to ${sum}, not to 100`);
  }

  const steps = checked.ratchetSteps;
  if (!Number.isInteger(steps) || steps < 0) refuse(`ratchetSteps is ${steps}, not a whole number of 0 or more`);

  // The engine computes its floor as initial capital x (floor + steps x lock-in step).
  // With the floor and the lock-in step of the vault config, the two sides are equal.
  if (!(ctx.initialCapital > 0)) refuse("the initial capital of the request is not above 0");
  const engineRatio = checked.floorValue / ctx.initialCapital;
  const vaultRatio = (ctx.floorBps + steps * ctx.lockinBps) / 10_000;
  if (!(Math.abs(engineRatio - vaultRatio) <= RATIO_ROUNDING * vaultRatio)) {
    refuse(
      `the engine floor is ${(engineRatio * 100).toFixed(4)}% of the start value at ${steps} ratchet steps, ` +
        `and the vault config gives ${(vaultRatio * 100).toFixed(4)}%: ` +
        "the engine does not run with the floor and the lock-in step of the vault"
    );
  }

  // At 0 steps the floor does not show the lock-in step, so the number of steps is checked too:
  // an engine with a larger lock-in step reports too few steps for the same high-water mark.
  if (ctx.lockinBps > 0) {
    const highWaterMark = Math.max(ctx.maxNav, checked.newMaxNav);
    const step = ctx.initialCapital * (ctx.lockinBps / 10_000);
    const gained = Math.max((highWaterMark - ctx.initialCapital) / step, 0);
    const room = RATIO_ROUNDING * Math.max(gained, 1);
    if (!(gained >= steps - room && gained < steps + 1 + room)) {
      refuse(
        `ratchetSteps is ${steps}, and the lock-in step of the vault config gives ${Math.floor(gained)} ` +
          "for the same high-water mark: the engine does not run with the lock-in step of the vault"
      );
    }
  }
  return checked;
}

export type EngineOutcome =
  | { kind: "ok" }
  | { kind: "refused"; message: string }
  | { kind: "error"; reason: string; inARow: number };

/// The engine alerts of one keeper cycle. `limit` is ALERT_FAILED_CYCLES: with no value, `engine_down` is off.
export function engineAlerts(outcome: EngineOutcome, limit: number | undefined, note = ""): StepResult {
  if (outcome.kind === "ok") return { evaluated: ["engine_down", "engine_answer_refused"] };
  if (outcome.kind === "refused") {
    return {
      alerts: [{ key: "engine_answer_refused", message: `${outcome.message}. The keeper does not trade.${note}` }],
      evaluated: ["engine_down"],
    };
  }
  // Under the limit the alert keeps its state: a restart in an outage does not clear it.
  if (limit === undefined || outcome.inARow < limit) return {};
  const message =
    `the engine gave no usable answer ${outcome.inARow} cycles in a row (${outcome.reason}). ` +
    `The keeper does not trade.${note}`;
  return { alerts: [{ key: "engine_down", message }] };
}
