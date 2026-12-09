import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { planAlerts, type OpenAlert } from "../src/alertPlan.js";

const NOW = new Date("2026-12-09T12:00:00Z");
const HOUR = 3_600_000;
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

function open(key: string, sentMinutesAgo: number | null, seenMinutesAgo = 90): OpenAlert {
  return {
    key,
    message: `old ${key}`,
    firstSeenAt: minutesAgo(seenMinutesAgo),
    lastSentAt: sentMinutesAgo === null ? null : minutesAgo(sentMinutesAgo),
  };
}

describe("planAlerts", () => {
  test("a new alert opens", () => {
    const actions = planAlerts([], [{ key: "oracle", message: "no price" }], new Set(), NOW, HOUR);
    assert.deepEqual(actions, [{ kind: "open", key: "oracle", message: "no price" }]);
  });

  test("an open alert gets a reminder after the repeat time, with the minutes it is open", () => {
    const alert = { key: "oracle", message: "no price" };
    assert.deepEqual(planAlerts([open("oracle", 60)], [alert], new Set(), NOW, HOUR), [
      { kind: "remind", key: "oracle", message: "no price", openMinutes: 90 },
    ]);
    assert.deepEqual(planAlerts([open("oracle", null)], [alert], new Set(), NOW, HOUR), [
      { kind: "remind", key: "oracle", message: "no price", openMinutes: 90 },
    ]);
  });

  test("before the repeat time only the message is stored", () => {
    const actions = planAlerts([open("oracle", 59)], [{ key: "oracle", message: "no price" }], new Set(), NOW, HOUR);
    assert.deepEqual(actions, [{ kind: "update", key: "oracle", message: "no price" }]);
  });

  test("an open alert that was checked and is not true any more clears", () => {
    const actions = planAlerts([open("paused", 5)], [], new Set(["paused"]), NOW, HOUR);
    assert.deepEqual(actions, [{ kind: "clear", key: "paused", message: "old paused" }]);
  });

  test("a key that was not evaluated does not clear", () => {
    const rows = [open("floor_reached", 5), open("cycle_failing", 5), open("paused", 5)];
    const actions = planAlerts(rows, [], new Set(["paused"]), NOW, HOUR);
    assert.deepEqual(
      actions.map((action) => `${action.kind} ${action.key}`),
      ["clear paused"]
    );
    assert.deepEqual(planAlerts(rows, [], new Set(), NOW, HOUR), []);
  });

  test("the same key twice in one call gives one action", () => {
    const twice = [
      { key: "oracle", message: "first" },
      { key: "oracle", message: "second" },
    ];
    assert.deepEqual(planAlerts([], twice, new Set(), NOW, HOUR), [{ kind: "open", key: "oracle", message: "first" }]);
  });
});
