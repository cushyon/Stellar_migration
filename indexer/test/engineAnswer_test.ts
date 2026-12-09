import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { planAlerts, type OpenAlert } from "../src/alertPlan.js";
import {
  EngineAnswerError,
  engineAlerts,
  validateEngineAnswer,
  type EngineAnswerContext,
} from "../src/engineAnswer.js";

// The public testnet vault on 2026-12-09: floor 6000 bps, lock-in step 1900 bps,
// start value 13005032258 and share value 12130727466 (14 decimals).
const INITIAL = 0.00013005032258;
const VAULT: EngineAnswerContext = {
  initialCapital: INITIAL,
  maxNav: INITIAL,
  floorBps: 6000,
  lockinBps: 1900,
  sumTolerancePct: 1,
};

// Answers of the public testnet engine on 2026-12-09 for the values of that vault.
// `maxNav` is the `max_nav` of each request.
const LIVE_ANSWERS = [
  {
    maxNav: 0.00013005032258,
    answer: {
      percentageAsset1: 71.35117207067523,
      percentageAsset2: 28.64882792932477,
      limitOrderPrice: 0.06191828751659499,
      quantityRisky: 0.0007129173713719678,
      quantitySafe: 0.00003475311239487781,
      newNav: 0.00012130727470112218,
      newMaxNav: 0.00013005032258,
      floorValue: 0.000078030193548,
      ratchetSteps: 0,
    },
  },
  {
    maxNav: 0.000156060387096,
    answer: {
      percentageAsset1: 30.612376559722364,
      percentageAsset2: 69.38762344027764,
      limitOrderPrice: 0.061918287516594984,
      quantityRisky: 0.00030586876704406156,
      quantitySafe: 0.00008417223497527784,
      newNav: 0.00012130727470112218,
      newMaxNav: 0.000156060387096,
      floorValue: 0.00010273975483820001,
      ratchetSteps: 1,
    },
  },
  {
    maxNav: 0.000208080516128,
    answer: {
      percentageAsset1: 0,
      percentageAsset2: 100,
      limitOrderPrice: 0,
      quantityRisky: 0,
      quantitySafe: 0.00012130727470112218,
      newNav: 0.00012130727470112218,
      newMaxNav: 0.000208080516128,
      floorValue: 0.0001521588774186,
      ratchetSteps: 3,
    },
  },
  {
    maxNav: 0.000377145935482,
    answer: {
      percentageAsset1: 0,
      percentageAsset2: 100,
      limitOrderPrice: 0,
      quantityRisky: 0,
      quantitySafe: 0.00012130727470112218,
      newNav: 0.00012130727470112218,
      newMaxNav: 0.000377145935482,
      floorValue: 0.00032512580645,
      ratchetSteps: 10,
    },
  },
  {
    maxNav: 0.000117045290322,
    answer: {
      percentageAsset1: 71.35117207067523,
      percentageAsset2: 28.64882792932477,
      limitOrderPrice: 0.06191828751659499,
      quantityRisky: 0.0007129173713719678,
      quantitySafe: 0.00003475311239487781,
      newNav: 0.00012130727470112218,
      newMaxNav: 0.00012130727470112218,
      floorValue: 0.000078030193548,
      ratchetSteps: 0,
    },
  },
];

const VALID = LIVE_ANSWERS[0].answer;
const refusal = (answer: unknown, ctx: EngineAnswerContext = VAULT): string => {
  try {
    validateEngineAnswer(answer, ctx);
  } catch (e) {
    assert.ok(e instanceof EngineAnswerError, `expected an EngineAnswerError, got ${String(e)}`);
    return e.message;
  }
  assert.fail("the answer was accepted");
};

// The answer of an engine with another floor or lock-in step, for a high-water mark of `gain` x the start value.
function engineAnswerWith(floor: number, lockin: number, gain: number) {
  const maxNav = INITIAL * gain;
  const steps = Math.max(Math.trunc((maxNav - INITIAL) / (INITIAL * lockin)), 0);
  return {
    maxNav,
    answer: { ...VALID, newMaxNav: maxNav, floorValue: INITIAL * (floor + steps * lockin), ratchetSteps: steps },
  };
}

describe("validateEngineAnswer", () => {
  test("the answers of the testnet engine pass, and come back with no change", () => {
    for (const { maxNav, answer } of LIVE_ANSWERS) {
      assert.equal(validateEngineAnswer(answer, { ...VAULT, maxNav }), answer);
    }
  });

  test("an answer that is not an object of numbers is refused", () => {
    assert.equal(refusal(null), "the answer is not an object");
    assert.equal(refusal("71"), "the answer is not an object");
    assert.equal(refusal([]), "percentageAsset1 is not a finite number");
    assert.equal(refusal({ ...VALID, percentageAsset1: NaN }), "percentageAsset1 is not a finite number");
    assert.equal(refusal({ ...VALID, percentageAsset2: Infinity }), "percentageAsset2 is not a finite number");
    assert.equal(refusal({ ...VALID, percentageAsset1: "71.35" }), "percentageAsset1 is not a finite number");
    assert.equal(refusal({ ...VALID, limitOrderPrice: null }), "limitOrderPrice is not a finite number");
    const { newMaxNav: _removed, ...partial } = VALID;
    assert.equal(refusal(partial), "newMaxNav is not a finite number");
  });

  test("a percentage outside 0 to 100 is refused", () => {
    assert.match(refusal({ ...VALID, percentageAsset1: -1, percentageAsset2: 101 }), /^percentageAsset1 is -1, outside/);
    assert.match(refusal({ ...VALID, percentageAsset1: 101, percentageAsset2: -1 }), /^percentageAsset1 is 101, outside/);
    assert.match(refusal({ ...VALID, percentageAsset1: 0, percentageAsset2: 100.1 }), /^percentageAsset2 is 100.1, outside/);
  });

  test("the rounding of the engine at 100% is not a fault", () => {
    const allRisky = { ...VALID, percentageAsset1: 100.00000000000001, percentageAsset2: -1.4e-14 };
    assert.equal(validateEngineAnswer(allRisky, VAULT), allRisky);
  });

  test("a sum further than the tolerance from 100 is refused", () => {
    assert.match(refusal({ ...VALID, percentageAsset1: 71, percentageAsset2: 26 }), /^the two percentages add up to 97/);
    assert.match(refusal({ ...VALID, percentageAsset1: 71, percentageAsset2: 30.5 }), /^the two percentages add up to 101.5/);
    const near = { ...VALID, percentageAsset1: 71, percentageAsset2: 28.5 };
    assert.equal(validateEngineAnswer(near, VAULT), near);
    assert.match(refusal(near, { ...VAULT, sumTolerancePct: 0 }), /^the two percentages add up to 99.5/);
    assert.equal(validateEngineAnswer(VALID, { ...VAULT, sumTolerancePct: 0 }), VALID);
  });

  test("a number of ratchet steps that is not a whole number of 0 or more is refused", () => {
    assert.match(refusal({ ...VALID, ratchetSteps: -1 }), /^ratchetSteps is -1/);
    assert.match(refusal({ ...VALID, ratchetSteps: 0.5 }), /^ratchetSteps is 0.5/);
  });

  test("an engine with another floor is refused", () => {
    for (const gain of [1, 1.3, 2]) {
      const { maxNav, answer } = engineAnswerWith(0.5, 0.19, gain);
      assert.match(refusal(answer, { ...VAULT, maxNav }), /^the engine floor is /);
    }
    assert.match(refusal(VALID, { ...VAULT, floorBps: 6001 }), /^the engine floor is 60.0000% .* the vault config gives 60.0100%/);
  });

  test("an engine with a smaller lock-in step is refused from its first step", () => {
    const under = engineAnswerWith(0.6, 0.16, 1.1);
    assert.equal(validateEngineAnswer(under.answer, { ...VAULT, maxNav: under.maxNav }), under.answer);
    const { maxNav, answer } = engineAnswerWith(0.6, 0.16, 1.17);
    assert.equal(answer.ratchetSteps, 1);
    assert.match(refusal(answer, { ...VAULT, maxNav }), /^the engine floor is 76.0000% .* the vault config gives 79.0000%/);
  });

  test("an engine with a larger lock-in step is refused from the first step of the vault", () => {
    const under = engineAnswerWith(0.6, 0.3, 1.18);
    assert.equal(validateEngineAnswer(under.answer, { ...VAULT, maxNav: under.maxNav }), under.answer);
    // Between the two steps the engine floor is still 60%, but the engine counts 0 steps and the vault 1.
    const { maxNav, answer } = engineAnswerWith(0.6, 0.3, 1.25);
    assert.equal(answer.ratchetSteps, 0);
    assert.match(refusal(answer, { ...VAULT, maxNav }), /^ratchetSteps is 0, and the lock-in step of the vault config gives 1 /);
    // An answer cannot hide the high-water mark of the request.
    assert.match(refusal({ ...answer, newMaxNav: INITIAL }, { ...VAULT, maxNav }), /^ratchetSteps is 0, /);
  });

  test("a high-water mark exactly on a step passes with the step count of the engine", () => {
    for (const steps of [1, 2, 7, 10, 150]) {
      const { maxNav, answer } = engineAnswerWith(0.6, 0.19, 1 + steps * 0.19);
      assert.ok(Math.abs(answer.ratchetSteps - steps) <= 1);
      assert.equal(validateEngineAnswer(answer, { ...VAULT, maxNav }), answer);
    }
  });

  test("a vault with no lock-in step accepts only 0 steps", () => {
    const flat = { ...VAULT, lockinBps: 0, maxNav: INITIAL * 3 };
    const answer = { ...VALID, newMaxNav: INITIAL * 3 };
    assert.equal(validateEngineAnswer(answer, flat), answer);
    assert.match(
      refusal({ ...answer, ratchetSteps: 1, floorValue: INITIAL * 0.79 }, flat),
      /^the engine floor is 79.0000% .* the vault config gives 60.0000%/
    );
  });

  test("a start value of 0 is refused", () => {
    assert.equal(refusal(VALID, { ...VAULT, initialCapital: 0 }), "the initial capital of the request is not above 0");
  });
});

describe("engineAlerts", () => {
  test("an accepted answer clears the two engine alerts", () => {
    assert.deepEqual(engineAlerts({ kind: "ok" }, 3), { evaluated: ["engine_down", "engine_answer_refused"] });
    assert.deepEqual(engineAlerts({ kind: "ok" }, undefined), { evaluated: ["engine_down", "engine_answer_refused"] });
  });

  test("a refused answer is an alert, and the engine is not down", () => {
    assert.deepEqual(engineAlerts({ kind: "refused", message: "the two percentages add up to 97, not to 100" }, undefined), {
      alerts: [
        {
          key: "engine_answer_refused",
          message: "the two percentages add up to 97, not to 100. The keeper does not trade.",
        },
      ],
      evaluated: ["engine_down"],
    });
  });

  test("engine_down opens after the limit of errors in a row", () => {
    assert.deepEqual(engineAlerts({ kind: "error", reason: "HTTP 401", inARow: 2 }, 3), {});
    assert.deepEqual(engineAlerts({ kind: "error", reason: "HTTP 401", inARow: 3 }, 3), {
      alerts: [
        {
          key: "engine_down",
          message: "the engine gave no usable answer 3 cycles in a row (HTTP 401). The keeper does not trade.",
        },
      ],
    });
    assert.equal(engineAlerts({ kind: "error", reason: "no answer", inARow: 9 }, 3).alerts?.length, 1);
  });

  test("with no ALERT_FAILED_CYCLES, engine_down is off", () => {
    assert.deepEqual(engineAlerts({ kind: "error", reason: "no answer", inARow: 500 }, undefined), {});
  });

  test("the note names a keeper vault that is not the indexed vault", () => {
    const refused = engineAlerts({ kind: "refused", message: "m" }, 3, " Keeper vault CAT5JP...");
    assert.equal(refused.alerts?.[0].message, "m. The keeper does not trade. Keeper vault CAT5JP...");
    const down = engineAlerts({ kind: "error", reason: "no answer", inARow: 3 }, 3, " Keeper vault CAT5JP...");
    assert.match(down.alerts?.[0].message ?? "", /The keeper does not trade\. Keeper vault CAT5JP\.\.\.$/);
  });

  test("an open engine_down stays open after a restart in an outage, and clears on the first answer", () => {
    const now = new Date("2026-12-09T08:00:00Z");
    const open: OpenAlert[] = [
      { key: "engine_down", message: "old", firstSeenAt: new Date("2026-12-09T07:00:00Z"), lastSentAt: now },
    ];
    const plan = (result: ReturnType<typeof engineAlerts>) =>
      planAlerts(open, result.alerts ?? [], new Set([...(result.evaluated ?? []), ...(result.alerts ?? []).map((a) => a.key)]), now, 3_600_000);

    assert.deepEqual(plan(engineAlerts({ kind: "error", reason: "no answer", inARow: 1 }, 3)), []);
    assert.deepEqual(
      plan(engineAlerts({ kind: "ok" }, 3)).map((action) => `${action.kind} ${action.key}`),
      ["clear engine_down"]
    );
    assert.deepEqual(
      plan(engineAlerts({ kind: "refused", message: "m" }, 3)).map((action) => `${action.kind} ${action.key}`),
      ["open engine_answer_refused", "clear engine_down"]
    );
  });
});
